#!/usr/bin/env node
// Stateful test double for the `gh` CLI used by queue.test.ts.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

export interface FakeRollupCheckRun {
  __typename: 'CheckRun'
  name: string
  status: string
  conclusion: string | null
  detailsUrl?: string | null
}

export interface FakeRollupStatusContext {
  __typename: 'StatusContext'
  context: string
  state: string
  targetUrl?: string | null
}

export type FakeRollupNode = FakeRollupCheckRun | FakeRollupStatusContext

export interface FakeWorkflowRun {
  id: number
  status: string
  conclusion: string | null
  run_attempt?: number
}

export interface FakePr {
  mergeCommit?: { oid: string } | null
  number: number
  title?: string
  labels?: Array<{ name: string }>
  createdAt?: string
  isDraft?: boolean
  reviewDecision?: string
  state?: string
  baseRefName?: string
  headRefName?: string
  headRefOid?: string
  headRepository?: { name: string } | null
  headRepositoryOwner?: { login: string } | null
  isCrossRepository?: boolean
  mergeable?: string
  mergeStateStatus?: string
  autoMergeRequest?: { enabledBy: string } | null
  committedDate?: string
  timeline?: Array<{ event: string; label?: { name: string }; created_at?: string }>
  timelineError?: string
  timelineMode?: string
  timelinePadBytes?: number
  rollupNodes?: FakeRollupNode[]
  rollupPages?: FakeRollupNode[][]
  rollupNull?: boolean
  graphqlError?: string
  graphqlErrors?: Array<{ message: string }>
  workflowRuns?: FakeWorkflowRun[]
  workflowRunsError?: string
  mergeableSequence?: string[]
  freezeHeadRefOid?: boolean
  views?: number
  viewError?: string
  viewErrorAfter?: number
  comments?: Array<string | { body: string; createdAt?: string }>
  commentsError?: string
  [key: string]: unknown
}

export interface FakeScenario {
  prs?: FakePr[]
  readyOverride?: number[]
  processingIssuesOverride?: Array<{ number: number; pull_request?: unknown }>
  nonPrIssues?: Array<{ number: number }>
  gitBareRepo?: string
  advanceBaseOnMerge?: boolean
  recordLabelTimeline?: boolean
  slurp?: boolean
  slurpResult?: unknown
  helpThrows?: boolean
  labelAddFails?: boolean
  removeLabelError?: string
  mergeError?: string
  disableMergeError?: string
  enableMergeError?: string
  directMergeError?: string
  rerunError?: string
  comments?: Array<{ pr: number; body: string; createdAt?: string }>
  mergeOps?: Array<{ pr: number; args: string[] }>
  reruns?: Array<{ id: string; token: string }>
  graphqlTokens?: string[]
  runsTokens?: string[]
}

const STDOUT_FD = 1
const scenarioPath = process.env.GH_SCENARIO
const logPath = process.env.GH_CALL_LOG
if (!scenarioPath || !logPath) {
  process.stderr.write('GH_SCENARIO and GH_CALL_LOG must be set\n')
  process.exit(1)
}

const scenarioFile: string = scenarioPath
const callLog: string = logPath
const scenario = JSON.parse(readFileSync(scenarioFile, 'utf8')) as FakeScenario
const args = process.argv.slice(2)
const calls: string[][] = JSON.parse(readFileSync(callLog, 'utf8'))
calls.push(args)
writeFileSync(callLog, JSON.stringify(calls))

function save(): void {
  writeFileSync(scenarioFile, JSON.stringify(scenario))
}

function fail(message: string, code = 1): never {
  process.stderr.write(`${message}\n`)
  save()
  process.exit(code)
}

function ok(value?: unknown): never {
  if (value !== undefined) {
    writeFileSync(STDOUT_FD, typeof value === 'string' ? value : `${JSON.stringify(value)}\n`)
  }
  save()
  process.exit(0)
}

function pr(number: string | number): FakePr {
  const found = (scenario.prs || []).find((item) => String(item.number) === String(number))
  if (!found) fail(`missing pr ${number}`)
  return found
}

function syncHeadFromBareRepo(item: FakePr): void {
  if (!scenario.gitBareRepo || item.freezeHeadRefOid || !item.headRefName) return
  try {
    const oid = execFileSync(
      'git',
      ['-C', scenario.gitBareRepo, 'rev-parse', `refs/heads/${item.headRefName}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim()
    if (oid) item.headRefOid = oid
  } catch {
    // branch may not exist in bare repo for non-git tests
  }
}

function pick(source: FakePr, fields: string[]): Record<string, unknown> {
  syncHeadFromBareRepo(source)
  const out: Record<string, unknown> = {}
  for (const field of fields) out[field] = source[field]
  return out
}

function jsonFields(): string[] | null {
  const index = args.indexOf('--json')
  if (index === -1) return null
  return args[index + 1].split(',')
}

function endpoint(): string {
  return args.find((arg) => arg.startsWith('repos/')) || ''
}

function flagValue(flag: string): string | null {
  const index = args.indexOf(flag)
  if (index === -1 || index + 1 >= args.length) return null
  return args[index + 1]
}

function parseGraphqlVars(): Record<string, string> {
  const vars: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '-f' || args[i] === '-F') && i + 1 < args.length) {
      const pair = args[i + 1]
      const eq = pair.indexOf('=')
      if (eq !== -1) {
        vars[pair.slice(0, eq)] = pair.slice(eq + 1)
      }
      i++
    }
  }
  return vars
}

function timelineOf(item: FakePr): unknown[] {
  const events: unknown[] = [...(item.timeline || [])]
  if (item.timelinePadBytes) {
    events.push({ event: 'commented', body: 'x'.repeat(item.timelinePadBytes) })
  }
  return events
}

function readStdin(): string {
  return readFileSync(0, 'utf8')
}

function pathNumber(path: string, pattern: RegExp): string {
  const match = path.match(pattern)
  if (!match) fail(`could not parse a PR number out of ${path}`)
  return match[1]
}

if (args[0] === 'api' && args[1] === '--help') {
  if (scenario.helpThrows) fail('help exploded')
  ok(scenario.slurp === false ? 'usage\n' : 'usage --slurp --paginate\n')
}

if (args[0] === 'api' && args[1] === 'graphql') {
  const vars = parseGraphqlVars()
  if (vars.number && !vars.sha) {
    const num = Number(vars.number)
    const item = (scenario.prs || []).find((candidate) => candidate.number === num)
    if (!item) {
      ok({ data: { repository: { pullRequest: null } } })
    }
    if (item.commentsError) fail(item.commentsError)
    const seeded = (item.comments || []).map((entry) =>
      typeof entry === 'string' ? { body: entry, createdAt: null } : { body: entry.body, createdAt: entry.createdAt ?? null },
    )
    const posted = (scenario.comments || [])
      .filter((c) => c.pr === num)
      .map((c) => ({ body: c.body, createdAt: c.createdAt ?? null }))
    const all = [...seeded, ...posted].slice(-20)
    ok({
      data: {
        repository: {
          pullRequest: {
            comments: {
              nodes: all,
            },
          },
        },
      },
    })
  }
  scenario.graphqlTokens = [...(scenario.graphqlTokens || []), process.env.GH_TOKEN || '']
  const sha = vars.sha || ''
  const cursor = vars.cursor || ''
  const item = (scenario.prs || []).find((candidate) => {
    syncHeadFromBareRepo(candidate)
    return candidate.headRefOid === sha
  })
  if (!item) {
    ok({ data: { repository: { object: null } } })
  }
  if (item.graphqlError) fail(item.graphqlError)
  if (item.graphqlErrors) ok({ errors: item.graphqlErrors })

  if (item.rollupNull) {
    ok({
      data: {
        repository: {
          object: {
            oid: item.headRefOid,
            committedDate: item.committedDate || '2026-01-01T00:00:00Z',
            statusCheckRollup: null,
          },
        },
      },
    })
  }

  const pages = item.rollupPages || [item.rollupNodes || []]
  const pageIndex = cursor ? Number(cursor.replace(/^page-/, '')) : 0
  const nodes = pages[pageIndex] || []
  const hasNextPage = pageIndex + 1 < pages.length
  ok({
    data: {
      repository: {
        object: {
          oid: item.headRefOid,
          committedDate: item.committedDate || '2026-01-01T00:00:00Z',
          statusCheckRollup: {
            contexts: {
              pageInfo: {
                hasNextPage,
                endCursor: hasNextPage ? `page-${pageIndex + 1}` : null,
              },
              nodes,
            },
          },
        },
      },
    },
  })
}

if (args[0] === 'api' && args.includes('--paginate') && args.includes('--slurp')) {
  if (scenario.slurpResult !== undefined) ok(scenario.slurpResult)
  const path = endpoint()
  const number = path.match(/\/issues\/(\d+)\/timeline/)?.[1]
  const item = number ? pr(number) : ({ number: 0, timeline: [] } as FakePr)
  if (item.timelineError) fail(item.timelineError)
  if (item.timelineMode === 'object') ok({ unexpected: true })
  ok([timelineOf(item)])
}

if (args[0] === 'api' && args.includes('-X')) {
  const method = args[args.indexOf('-X') + 1]
  const path = endpoint()
  if (method === 'POST' && /\/issues\/\d+\/labels$/.test(path)) {
    const number = pathNumber(path, /\/issues\/(\d+)\/labels/)
    const labels = (JSON.parse(readStdin()) as { labels: string[] }).labels
    if (scenario.labelAddFails) fail('label add failed')
    const item = pr(number)
    const existing = new Set((item.labels || []).map((l) => l.name))
    const next = [...(item.labels || [])]
    for (const label of labels) {
      if (!existing.has(label)) {
        next.push({ name: label })
        if (scenario.recordLabelTimeline) {
          item.timeline = [
            ...(item.timeline || []),
            { event: 'labeled', label: { name: label }, created_at: new Date().toISOString() },
          ]
        }
      }
    }
    item.labels = next
    ok([])
  }
  if (method === 'DELETE' && path.includes('/labels/')) {
    if (scenario.removeLabelError) fail(scenario.removeLabelError)
    const number = pathNumber(path, /\/issues\/(\d+)\/labels/)
    const name = decodeURIComponent(path.split('/labels/')[1])
    const item = pr(number)
    const before = (item.labels || []).length
    item.labels = (item.labels || []).filter((label) => label.name !== name)
    if (item.labels.length === before) fail('HTTP 404: Label does not exist')
    ok('')
  }
  fail(`unhandled api ${method} ${path}`)
}

if (args[0] === 'api') {
  const path = endpoint()
  if (path.includes('/issues?')) {
    if (scenario.processingIssuesOverride !== undefined) {
      ok(scenario.processingIssuesOverride)
    }
    const url = new URL(`https://example/${path}`)
    const wantedLabel = url.searchParams.get('labels') || ''
    const state = url.searchParams.get('state') || 'open'
    const matched = (scenario.prs || [])
      .filter((item) => {
        if (state === 'open' && item.state !== 'OPEN') return false
        return (item.labels || []).some((l) => l.name === wantedLabel)
      })
      .map((item) => ({ number: item.number, pull_request: {} }))
    ok([...(scenario.nonPrIssues || []), ...matched])
  }
  if (path.includes('/timeline')) {
    const number = pathNumber(path, /\/issues\/(\d+)\/timeline/)
    const item = pr(number)
    if (item.timelineError) fail(item.timelineError)
    if (item.timelineMode === 'object') ok({ unexpected: true })
    ok(timelineOf(item))
  }
  if (path.includes('/actions/runs?')) {
    scenario.runsTokens = [...(scenario.runsTokens || []), process.env.GH_TOKEN || '']
    const url = new URL(`https://example/${path}`)
    const headSha = url.searchParams.get('head_sha') || ''
    const item = (scenario.prs || []).find((candidate) => {
      syncHeadFromBareRepo(candidate)
      return candidate.headRefOid === headSha
    })
    if (item?.workflowRunsError) fail(item.workflowRunsError)
    ok({ workflow_runs: item?.workflowRuns || [] })
  }
  fail(`unhandled api ${path}`)
}

if (args[0] === 'pr' && args[1] === 'list') {
  const fields = jsonFields()
  if (!fields) fail('pr list without --json')
  if (scenario.readyOverride !== undefined) {
    ok(scenario.readyOverride.map((num) => pick(pr(num), fields)))
  }
  const base = flagValue('--base')
  const label = flagValue('--label')
  const state = flagValue('--state') || 'open'
  const matched = (scenario.prs || []).filter((item) => {
    if (state === 'open' && item.state !== 'OPEN') return false
    if (base && item.baseRefName !== base) return false
    if (label && !(item.labels || []).some((l) => l.name === label)) return false
    return true
  })
  ok(matched.map((item) => pick(item, fields)))
}

if (args[0] === 'pr' && args[1] === 'view') {
  const number = args[2]
  const item = pr(number)
  item.views = (item.views || 0) + 1
  if (item.viewErrorAfter != null && item.views > item.viewErrorAfter) {
    fail(item.viewError || 'later view failed')
  }
  if (item.viewError) fail(item.viewError)
  const fields = jsonFields()
  if (!fields) fail('pr view without --json')
  if (fields.length === 1 && fields[0] === 'mergeable' && item.mergeableSequence?.length) {
    ok({ mergeable: item.mergeableSequence.shift() })
  }
  ok(pick(item, fields))
}

if (args[0] === 'pr' && args[1] === 'comment') {
  const number = Number(args[2])
  const body = flagValue('--body') || ''
  scenario.comments = [...(scenario.comments || []), { pr: number, body }]
  ok('')
}

if (args[0] === 'pr' && args[1] === 'merge') {
  const number = Number(args[2])
  const isDisable = args.includes('--disable-auto')
  const isAuto = args.includes('--auto')
  scenario.mergeOps = [...(scenario.mergeOps || []), { pr: number, args: args.slice(2) }]
  if (scenario.mergeError) fail(scenario.mergeError)
  if (isDisable && scenario.disableMergeError) fail(scenario.disableMergeError)
  if (isAuto && scenario.enableMergeError) fail(scenario.enableMergeError)
  if (!isDisable && !isAuto && scenario.directMergeError) fail(scenario.directMergeError)
  const item = pr(number)
  if (isDisable) {
    item.autoMergeRequest = null
  } else if (isAuto) {
    item.autoMergeRequest = { enabledBy: 'queue' }
  } else {
    if (scenario.advanceBaseOnMerge && scenario.gitBareRepo && item.headRefName && item.baseRefName) {
      const baseRef = `refs/heads/${item.baseRefName}`
      const headRef = `refs/heads/${item.headRefName}`
      const baseSha = execFileSync('git', ['-C', scenario.gitBareRepo, 'rev-parse', baseRef], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
      const headSha = execFileSync('git', ['-C', scenario.gitBareRepo, 'rev-parse', headRef], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
      const mergedSha = execFileSync(
        'git',
        ['-C', scenario.gitBareRepo, 'commit-tree', `${headSha}^{tree}`, '-p', baseSha, '-m', `Merge PR #${number}`],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'merge-queue[bot]',
            GIT_AUTHOR_EMAIL: 'merge-queue[bot]@users.noreply.github.com',
            GIT_COMMITTER_NAME: 'merge-queue[bot]',
            GIT_COMMITTER_EMAIL: 'merge-queue[bot]@users.noreply.github.com',
          },
        },
      ).trim()
      execFileSync('git', ['-C', scenario.gitBareRepo, 'update-ref', baseRef, mergedSha], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    }
    item.state = 'MERGED'
    item.autoMergeRequest = null
  }
  ok('')
}

if (args[0] === 'run' && args[1] === 'rerun') {
  if (scenario.rerunError) fail(scenario.rerunError)
  scenario.reruns = [...(scenario.reruns || []), { id: args[2], token: process.env.GH_TOKEN || '' }]
  ok('')
}

fail(`unhandled gh ${args.join(' ')}`)
