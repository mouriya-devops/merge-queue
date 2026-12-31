// Which queued PRs may verify now, and which must wait for a conflicting PR to land first.
import { spawnSync } from 'node:child_process'
import { type PatchIds, patchIdsBetween } from './patch.ts'

export const ENTRY_REF_PREFIX = 'refs/tally/queue/'
export const admissionRef = (targetBranch: string): string => `refs/merge-queue/admission/${targetBranch}`

const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024
const FIELD = '\x1f'
const RECORD = '\x1e'

export type Phase = 'verifying' | 'committed' | 'away'

/** Written by the coordinator that owns the PR; the queue only reads it. */
export interface Entry {
  readonly key: string
  readonly pr: number
  readonly enteredAt: string
  readonly phase: Phase
  readonly bug: boolean
  readonly updatedAt: string
}

export interface Participant {
  readonly pr: number
  readonly head: string
  readonly at: string
  readonly key: string
  readonly phase: Phase
  readonly express: boolean
}

export interface Grant {
  readonly head: string
  readonly state: 'admitted' | 'waiting'
  readonly waitingFor: readonly number[]
  readonly express: boolean
  readonly base: 'clean' | 'conflict'
}

export type Grants = Readonly<Record<string, Grant>>

const PHASES: readonly string[] = ['verifying', 'committed', 'away']
const isPhase = (value: unknown): value is Phase => typeof value === 'string' && PHASES.includes(value)
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

function jsonBody(message: string): unknown {
  const start = message.indexOf('{')
  if (start === -1) return null
  try {
    return JSON.parse(message.slice(start))
  } catch {
    return null
  }
}

export function parseEntry(refName: string, updatedAt: string, message: string): Entry | null {
  const body = jsonBody(message)
  if (!isRecord(body)) return null
  const { pr, enteredAt, phase, bug } = body
  if (typeof pr !== 'number' || !Number.isInteger(pr) || pr <= 0) return null
  if (typeof enteredAt !== 'string' || !Number.isFinite(Date.parse(enteredAt))) return null
  if (!isPhase(phase) || typeof bug !== 'boolean') return null
  return { key: refName.slice(ENTRY_REF_PREFIX.length), pr, enteredAt, phase, bug, updatedAt }
}

export function parseGrants(message: string): Grants {
  const body = jsonBody(message)
  if (!isRecord(body) || !isRecord(body.prs)) return {}
  const grants: Record<string, Grant> = {}
  for (const [pr, raw] of Object.entries(body.prs)) {
    if (!isRecord(raw) || typeof raw.head !== 'string' || !Array.isArray(raw.waitingFor)) continue
    if (raw.state !== 'admitted' && raw.state !== 'waiting') continue
    grants[pr] = {
      head: raw.head,
      state: raw.state,
      waitingFor: raw.waitingFor.filter((n): n is number => typeof n === 'number'),
      express: raw.express === true,
      base: raw.base === 'conflict' ? 'conflict' : 'clean',
    }
  }
  return grants
}

export const renderGrants = (grants: Grants): string => `merge-queue admission\n\n${JSON.stringify({ prs: grants })}\n`

export function compareTurn(a: Participant, b: Participant): number {
  if (a.express !== b.express) return a.express ? -1 : 1
  return Date.parse(a.at) - Date.parse(b.at) || (a.key < b.key ? -1 : a.key > b.key ? 1 : a.pr - b.pr)
}

/**
 * Lists, for each PR, the conflicting PRs that must land before it may verify or land. An express PR waits
 * only for earlier express PRs. Every other PR waits for express PRs until they land, however long that
 * takes, and for earlier PRs that are still active.
 */
export function decide(
  participants: readonly Participant[],
  clash: (a: Participant, b: Participant) => boolean,
): ReadonlyMap<number, readonly number[]> {
  return new Map(
    participants.map((own) => [
      own.pr,
      participants
        .filter(
          (other) =>
            other.pr !== own.pr &&
            compareTurn(other, own) < 0 &&
            (other.express || other.phase !== 'away') &&
            clash(other, own),
        )
        .map((other) => other.pr),
    ]),
  )
}

/** A landed bug PR whose coordinator still brings the issues it affects up to date. */
export interface Settling {
  readonly pr: number
  readonly conflictsWith: (head: string) => boolean
}

function run(dir: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf-8', maxBuffer: GIT_MAX_BUFFER_BYTES })
  if (res.error) throw res.error
  return { status: res.status, stdout: res.stdout.trim(), stderr: res.stderr.trim() }
}

function must(dir: string, args: readonly string[]): string {
  const res = run(dir, args)
  if (res.status !== 0) throw new Error(`git ${args[0]} failed: ${res.stderr || res.stdout}`)
  return res.stdout
}

export function readEntries(dir: string, onInvalid: (refName: string) => void): Entry[] {
  const format = `%(refname)%1f%(committerdate:iso-strict)%1f%(contents)%1e`
  const entries: Entry[] = []
  for (const record of must(dir, ['for-each-ref', `--format=${format}`, ENTRY_REF_PREFIX]).split(RECORD)) {
    const [refName = '', updatedAt = '', message = ''] = record.trimStart().split(FIELD)
    if (refName === '') continue
    const entry = parseEntry(refName, updatedAt, message)
    if (entry === null) onInvalid(refName)
    else entries.push(entry)
  }
  return entries
}

export function readGrants(dir: string, targetBranch: string): Grants {
  const res = run(dir, ['log', '-1', '--format=%B', admissionRef(targetBranch), '--'])
  return res.status === 0 ? parseGrants(res.stdout) : {}
}

export const samePatch = (a: PatchIds, b: PatchIds): boolean => a.patchId === b.patchId || a.patchIdU0 === b.patchIdU0

/** Compares branches by laying one branch's patch on top of the other, without touching a work tree. */
export class BranchComparer {
  readonly #dir: string
  readonly #target: string
  readonly #patches = new Map<string, { readonly from: string; readonly ids: PatchIds }>()
  readonly #landed = new Map<string, string>()
  readonly #pairs = new Map<string, boolean>()

  constructor(dir: string, target: string) {
    this.#dir = dir
    this.#target = must(dir, ['rev-parse', target])
  }

  #patch(head: string): { readonly from: string; readonly ids: PatchIds } {
    const known = this.#patches.get(head)
    if (known) return known
    const from = must(this.#dir, ['merge-base', this.#target, head])
    const patch = { from, ids: patchIdsBetween(this.#dir, from, head) }
    this.#patches.set(head, patch)
    return patch
  }

  /** Tree of `onto` plus the patch of `head`, or null when the patch conflicts or changes. */
  #laid(head: string, onto: string): string | null {
    const { from, ids } = this.#patch(head)
    const res = run(this.#dir, ['merge-tree', '--write-tree', `--merge-base=${from}`, onto, head])
    if (res.status === 1) return null
    if (res.status !== 0) throw new Error(`git merge-tree failed: ${res.stderr || res.stdout}`)
    const tree = res.stdout.split('\n')[0] ?? ''
    return samePatch(ids, patchIdsBetween(this.#dir, onto, tree)) ? tree : null
  }

  /** The target branch as it would be once `head` lands; the branch itself while it conflicts with the target. */
  #afterLanding(head: string): string {
    const known = this.#landed.get(head)
    if (known) return known
    const tree = this.#laid(head, this.#target)
    const commit = tree === null ? head : must(this.#dir, ['commit-tree', tree, '-p', this.#target, '-m', 'landed'])
    this.#landed.set(head, commit)
    return commit
  }

  fitsTarget(head: string): boolean {
    return this.#laid(head, this.#target) !== null
  }

  clash(a: string, b: string): boolean {
    const key = a < b ? `${a} ${b}` : `${b} ${a}`
    const known = this.#pairs.get(key)
    if (known !== undefined) return known
    // A branch that already conflicts with the target fails on top of every updated branch, so only the
    // other branch's patch tells whether the two conflict with each other.
    const aFits = this.fitsTarget(a)
    const bFits = this.fitsTarget(b)
    const result =
      ((bFits || !aFits) && this.#laid(b, this.#afterLanding(a)) === null) ||
      ((aFits || !bFits) && this.#laid(a, this.#afterLanding(b)) === null)
    this.#pairs.set(key, result)
    return result
  }
}

/**
 * Compares branches with a PR that already landed as `commit`, as they stood just before it landed: the
 * target contains its patch by now. A branch that builds on `commit` does not conflict with it.
 */
export function settlingOf(dir: string, pr: number, commit: string): Settling {
  const comparer = new BranchComparer(dir, `${commit}^`)
  return {
    pr,
    conflictsWith: (head) =>
      run(dir, ['merge-base', '--is-ancestor', commit, head]).status !== 0 && comparer.clash(commit, head),
  }
}
