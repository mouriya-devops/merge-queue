#!/usr/bin/env node
// Zero-dependency Node 22+ TypeScript merge-queue state machine.
// Commands: dequeue | check-completion | cleanup | watchdog (see action.yml).
//
// Stateless by design: all coordination truth lives in GitHub itself:
//   - Landing PR: the one open PR targeting target_branch carrying processing_label
//   - Queue entries of coordinated PRs: refs/tally/queue/*, written by their coordinator, only read here
//   - Admissions: refs/merge-queue/admission/<target_branch>, written only here
//   - Watched SHA: live PR headRefOid
//   - Claimed/synced clock: max(latest processing_label timeline event, head commit committedDate)
//   - Cancelled-check rerun budget: authoritative run_attempt from Actions Runs API
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  admissionRef,
  BranchComparer,
  compareTurn,
  decide,
  type Entry,
  ENTRY_REF_PREFIX,
  type Grant,
  type Grants,
  type Participant,
  type Phase,
  readEntries,
  readGrants,
  renderGrants,
  type Settling,
  samePatch,
  settlingOf,
} from './admission.ts'
import { errorText } from './errors.ts'
import { paginate } from './pagination.ts'
import { patchIdsOfRange } from './patch.ts'

type PrNumber = string | number

interface GhLabel {
  name: string
}

interface GhRepoRef {
  name: string
}

interface GhOwnerRef {
  login: string
}

interface PrSnapshot {
  number: number
  state: string
  baseRefName: string
  headRefName: string
  headRefOid: string
  headRepository?: GhRepoRef | null
  headRepositoryOwner?: GhOwnerRef | null
  isCrossRepository?: boolean
  mergeable: string
  mergeStateStatus: string
  labels?: GhLabel[]
  autoMergeRequest?: { enabledBy?: unknown } | null
  title: string
  reviewDecision?: string
  isDraft: boolean
  createdAt: string
  mergeCommit?: { oid: string } | null
}

interface PrStatus {
  mergeStateStatus: string
  headRefOid: string
  autoMergeRequest: { enabledBy?: unknown } | null
}

interface RestIssue {
  number: number
  pull_request?: unknown
}

interface TimelineEvent {
  event: string
  label?: { name?: string }
  created_at?: string
}

interface RollupCheckRunNode {
  __typename: 'CheckRun'
  name: string
  status: string
  conclusion: string | null
  detailsUrl?: string | null
}

interface RollupStatusContextNode {
  __typename: 'StatusContext'
  context: string
  state: string
  targetUrl?: string | null
}

type RollupContextNode = RollupCheckRunNode | RollupStatusContextNode

interface RollupGraphQLResponse {
  errors?: Array<{ message?: string }>
  data?: {
    repository?: {
      object?: {
        oid?: string
        committedDate?: string
        statusCheckRollup?: {
          contexts?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
            nodes?: Array<RollupContextNode | null>
          }
        } | null
      } | null
    } | null
  }
}

type CheckBucket = 'fail' | 'cancelled' | 'pending' | 'pass'

interface EvaluatedCheck {
  name: string
  bucket: CheckBucket
  link: string
}

interface CommitRollup {
  oid: string
  committedDate: string | null
  checks: EvaluatedCheck[]
}

interface WorkflowRunItem {
  id: number
  status: string
  conclusion: string | null
  run_attempt?: number
}

interface WorkflowRunsResponse {
  workflow_runs?: WorkflowRunItem[]
}

interface MaintainResult {
  outcome: 'idle' | 'acted' | 'waiting'
  snap?: PrSnapshot
  rollup?: CommitRollup | null
}

type EvictReason =
  | 'conflict'
  | 'patch_changed'
  | 'checks_failed'
  | 'checks_cancelled'
  | 'stale'
  | 'fork_pr'
  | 'review_blocked'
  | 'update_failed'

const VALID_MERGE_METHODS = new Set(['squash', 'merge', 'rebase'])
const GH_MAX_BUFFER_BYTES = 64 * 1024 * 1024
const MAX_GRAPHQL_PAGES = 50

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

function parseRepo(repo: string): [string, string] {
  const parts = repo.split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid GITHUB_REPOSITORY (expected owner/name): ${repo}`)
  }
  return [parts[0], parts[1]]
}

function parseList(raw: string | undefined, fallback: string): string[] {
  const source = raw === undefined ? fallback : raw
  return source
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function parseNumberEnv(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n < min) {
    throw new Error(`Invalid numeric configuration value: ${raw}`)
  }
  return n
}

const REPO = requireEnv('GITHUB_REPOSITORY')
const [OWNER, REPO_NAME] = parseRepo(REPO)
const COMMAND = requireEnv('MQ_COMMAND')
const TARGET_BRANCH = requireEnv('MQ_TARGET_BRANCH')
const MERGE_METHOD = process.env.MQ_MERGE_METHOD || 'squash'
if (!VALID_MERGE_METHODS.has(MERGE_METHOD)) {
  throw new Error(`Invalid MQ_MERGE_METHOD: ${MERGE_METHOD} (expected squash, merge, or rebase)`)
}
const READY_LABEL = process.env.MQ_READY_LABEL || 'merge-queue: ready'
const PROCESSING_LABEL = process.env.MQ_PROCESSING_LABEL || 'merge-queue: processing'
const PREPARING_LABEL = (process.env.MQ_PREPARING_LABEL ?? 'merge-queue: preparing').trim()
const PRIORITY_LABEL = (process.env.MQ_PRIORITY_LABEL ?? 'bug').trim()
const COORDINATED_LABEL = 'ghc'
const REQUIRES_ACTION_LABEL = process.env.MQ_REQUIRES_ACTION_LABEL || 'merge-queue: action-required'
const BLOCK_LABELS = parseList(process.env.MQ_BLOCK_LABELS, 'dont merge,do not merge')
const REQUIRE_REVIEW = process.env.MQ_REQUIRE_REVIEW === 'true'
const REQUIRE_CHECKS = process.env.MQ_REQUIRE_CHECKS !== 'false'
const VERIFY_PATCH_ID = process.env.MQ_VERIFY_PATCH_ID !== 'false'
const IGNORE_CHECK_PREFIXES = parseList(process.env.MQ_IGNORE_CHECK_PREFIXES, 'evidence/')
const STALE_AFTER_MINUTES = parseNumberEnv(process.env.MQ_STALE_AFTER_MINUTES, 90, 0)
const MAX_CHECK_RERUN_ATTEMPTS = parseNumberEnv(process.env.MQ_MAX_CHECK_RERUNS, 2, 0)
const EVENT_PR_NUMBER = process.env.MQ_EVENT_PR_NUMBER || ''
const EVENT_ACTION = process.env.MQ_EVENT_ACTION || ''
const DRY_RUN = process.env.MQ_DRY_RUN === 'true'
const UPDATE_BRANCH_POLL_ATTEMPTS = parseNumberEnv(process.env.MQ_UPDATE_BRANCH_POLL_ATTEMPTS, 12, 1)
const UPDATE_BRANCH_POLL_INTERVAL_MS = parseNumberEnv(process.env.MQ_UPDATE_BRANCH_POLL_INTERVAL_MS, 5000, 0)
const MERGEABLE_POLL_ATTEMPTS = parseNumberEnv(process.env.MQ_MERGEABLE_POLL_ATTEMPTS, 5, 0)
const MERGEABLE_POLL_INTERVAL_MS = parseNumberEnv(process.env.MQ_MERGEABLE_POLL_INTERVAL_MS, 3000, 0)
const MAX_DEQUEUE_RECURSION_DEPTH = parseNumberEnv(process.env.MQ_MAX_DEQUEUE_RECURSION_DEPTH, 20, 0)

function log(message: string): void {
  console.log(`[merge-queue:${COMMAND}] ${message}`)
}

function logAction(message: string): void {
  log(DRY_RUN ? `[dry-run] would ${message}` : message)
}

function sanitizeSecret(text: string): string {
  let out = text
  const token = process.env.GH_TOKEN || ''
  const defaultToken = process.env.MQ_GITHUB_TOKEN || ''
  if (token) {
    out = out.replaceAll(token, '***')
    out = out.replaceAll(Buffer.from(`x-access-token:${token}`).toString('base64'), '***')
  }
  if (defaultToken) {
    out = out.replaceAll(defaultToken, '***')
  }
  return out
}

function sh(args: string[], envOverride?: Record<string, string | undefined>): string {
  const env = envOverride ? { ...process.env, ...envOverride } : process.env
  return execFileSync(args[0], args.slice(1), {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
    maxBuffer: GH_MAX_BUFFER_BYTES,
  }).trim()
}

function gh(args: string[]): string {
  return sh(['gh', ...args])
}

function ghJson<T = unknown>(args: string[]): T {
  return JSON.parse(gh(args)) as T
}

function ghApiJson(method: string, endpoint: string, body: unknown): string {
  return execFileSync('gh', ['api', '-X', method, endpoint, '--input', '-'], {
    encoding: 'utf-8',
    input: JSON.stringify(body),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
    maxBuffer: GH_MAX_BUFFER_BYTES,
  }).trim()
}

function ghAsDefaultToken(args: string[]): string {
  if (!process.env.MQ_GITHUB_TOKEN) {
    throw new Error(
      'MQ_GITHUB_TOKEN is not set -- the calling job needs `permissions: checks: read` (and `actions: write` for reruns).',
    )
  }
  return sh(['gh', ...args], { GH_TOKEN: process.env.MQ_GITHUB_TOKEN })
}

function ghJsonAsDefaultToken<T = unknown>(args: string[]): T {
  return JSON.parse(ghAsDefaultToken(args)) as T
}

let cachedGhApiSupportsSlurp: boolean | undefined
function ghApiSupportsSlurp(): boolean {
  if (cachedGhApiSupportsSlurp !== undefined) return cachedGhApiSupportsSlurp
  try {
    cachedGhApiSupportsSlurp = /\b--slurp\b/.test(sh(['gh', 'api', '--help']))
  } catch {
    cachedGhApiSupportsSlurp = false
  }
  return cachedGhApiSupportsSlurp
}

function ghPaginatedJson(endpoint: string): TimelineEvent[] {
  const result = paginate(endpoint, { ghJson, supportsSlurp: ghApiSupportsSlurp() })
  return Array.isArray(result) ? (result as TimelineEvent[]) : []
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---- git helpers ----

function gitAuthEnv(): Record<string, string | undefined> {
  const token = process.env.GH_TOKEN || ''
  if (!token) return { GIT_TERMINAL_PROMPT: '0' }
  const serverUrl = (process.env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '')
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64')
  return {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${serverUrl}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  }
}

interface GitResult {
  ok: boolean
  status: number | null
  stdout: string
  stderr: string
}

function tryGit(dir: string, args: string[], opts: { auth?: boolean } = {}): GitResult {
  const env = opts.auth ? { ...process.env, ...gitAuthEnv() } : { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  const res = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
    maxBuffer: GH_MAX_BUFFER_BYTES,
  })
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  }
}

function git(dir: string, args: string[], opts: { auth?: boolean } = {}): string {
  const res = tryGit(dir, args, opts)
  if (!res.ok) {
    const detail = sanitizeSecret(res.stderr || res.stdout || `exit ${res.status}`)
    throw new Error(`git ${args[0]} failed: ${detail}`)
  }
  return res.stdout
}

function isGitAncestor(dir: string, ancestor: string, descendant: string): boolean {
  const res = tryGit(dir, ['merge-base', '--is-ancestor', ancestor, descendant])
  if (res.status === 0) return true
  if (res.status === 1) return false
  throw new Error(`git merge-base --is-ancestor failed: ${sanitizeSecret(res.stderr || res.stdout)}`)
}

// ---- helpers ----

function labelNamesOf(labels: GhLabel[] | undefined): string[] {
  return (labels || []).map((l) => l.name)
}

function isPreparing(labels: readonly string[]): boolean {
  return PREPARING_LABEL !== '' && labels.includes(PREPARING_LABEL)
}

const hasLabel = (labels: readonly string[], wanted: string): boolean =>
  wanted !== '' && labels.some((label) => label.toLowerCase() === wanted.toLowerCase())

/** A coordinated PR is express only when its entry says so: older coordinated PRs carry the label without the right. */
function isExpressPr(labels: readonly string[], entry: Entry | undefined): boolean {
  if (entry) return entry.bug
  return hasLabel(labels, PRIORITY_LABEL) && !hasLabel(labels, COORDINATED_LABEL) && !isPreparing(labels)
}

function findBlockLabel(labels: GhLabel[] | undefined, blockLabels: string[]): string | null {
  if (!labels || blockLabels.length === 0) return null
  const blockedLower = new Set(blockLabels.map((l) => l.toLowerCase()))
  for (const label of labels) {
    if (blockedLower.has(label.name.toLowerCase())) return label.name
  }
  return null
}

function isForkPr(pr: Pick<PrSnapshot, 'isCrossRepository' | 'headRepository' | 'headRepositoryOwner'>): boolean {
  if (pr.isCrossRepository) return true
  if (pr.headRepository === null) return true
  if (pr.headRepository && pr.headRepositoryOwner) {
    const headFull = `${pr.headRepositoryOwner.login}/${pr.headRepository.name}`.toLowerCase()
    if (headFull !== REPO.toLowerCase()) return true
  }
  return false
}

function compareIsoDates(a: string, b: string): number {
  const ams = Date.parse(a)
  const bms = Date.parse(b)
  if (Number.isFinite(ams) && Number.isFinite(bms)) return ams - bms
  return a.localeCompare(b)
}

function isIgnoredCheck(name: string): boolean {
  return IGNORE_CHECK_PREFIXES.some((prefix) => name.startsWith(prefix))
}

function classifyRollupNode(node: RollupContextNode): EvaluatedCheck | null {
  if (node.__typename === 'CheckRun') {
    if (isIgnoredCheck(node.name)) return null
    const link = node.detailsUrl || ''
    const status = (node.status || '').toUpperCase()
    const conclusion = (node.conclusion || '').toUpperCase()
    let bucket: CheckBucket
    if (status !== 'COMPLETED') {
      bucket = 'pending'
    } else if (
      conclusion === 'FAILURE' ||
      conclusion === 'TIMED_OUT' ||
      conclusion === 'ACTION_REQUIRED' ||
      conclusion === 'STARTUP_FAILURE' ||
      conclusion === 'ERROR'
    ) {
      bucket = 'fail'
    } else if (conclusion === 'CANCELLED') {
      bucket = 'cancelled'
    } else if (conclusion === 'SUCCESS' || conclusion === 'NEUTRAL' || conclusion === 'SKIPPED') {
      bucket = 'pass'
    } else {
      bucket = 'pending'
    }
    return { name: node.name, bucket, link }
  }

  if (node.__typename === 'StatusContext') {
    if (isIgnoredCheck(node.context)) return null
    const link = node.targetUrl || ''
    const state = (node.state || '').toUpperCase()
    let bucket: CheckBucket
    if (state === 'FAILURE' || state === 'ERROR') {
      bucket = 'fail'
    } else if (state === 'PENDING' || state === 'EXPECTED') {
      bucket = 'pending'
    } else if (state === 'SUCCESS') {
      bucket = 'pass'
    } else {
      bucket = 'pending'
    }
    return { name: node.context, bucket, link }
  }

  return null
}

// ---- GitHub reads & mutations ----

const PR_VIEW_FIELDS =
  'number,state,baseRefName,headRefName,headRefOid,headRepository,headRepositoryOwner,isCrossRepository,mergeable,mergeStateStatus,labels,autoMergeRequest,title,reviewDecision,isDraft,createdAt,mergeCommit'

function viewPr(prNumber: PrNumber): PrSnapshot {
  return ghJson<PrSnapshot>(['pr', 'view', String(prNumber), '--json', PR_VIEW_FIELDS])
}

async function resolveMergeable(prNumber: PrNumber, initialMergeable: string): Promise<string> {
  let mergeable = initialMergeable
  for (let attempt = 0; mergeable === 'UNKNOWN' && attempt < MERGEABLE_POLL_ATTEMPTS; attempt++) {
    await sleep(MERGEABLE_POLL_INTERVAL_MS)
    mergeable = ghJson<{ mergeable: string }>(['pr', 'view', String(prNumber), '--json', 'mergeable']).mergeable
  }
  return mergeable
}

function addLabel(prNumber: PrNumber, label: string): void {
  logAction(`add label "${label}" to PR #${prNumber}`)
  if (DRY_RUN) return
  ghApiJson('POST', `repos/${REPO}/issues/${prNumber}/labels`, { labels: [label] })
}

function removeLabel(prNumber: PrNumber, label: string): void {
  logAction(`remove label "${label}" from PR #${prNumber}`)
  if (DRY_RUN) return
  try {
    gh(['api', '-X', 'DELETE', `repos/${REPO}/issues/${prNumber}/labels/${encodeURIComponent(label)}`])
  } catch (err) {
    const message = errorText(err)
    if (!/404/.test(message)) {
      log(
        `Warning: could not remove label "${label}" from PR #${prNumber}, treating as already absent: ${message.split('\n')[0]}`,
      )
    }
  }
}

function comment(prNumber: PrNumber, body: string): void {
  logAction(`comment on PR #${prNumber}: ${body.split('\n')[0]}`)
  if (DRY_RUN) return
  gh(['pr', 'comment', String(prNumber), '--body', body])
}

function enableAutoMerge(
  prNumber: PrNumber,
  headRefOid: string,
  existingRollup?: CommitRollup | null,
): 'armed' | 'merged' | 'waiting' | 'failed' {
  logAction(`enable auto-merge (--${MERGE_METHOD}) on PR #${prNumber}`)
  if (DRY_RUN) return 'armed'
  try {
    gh(['pr', 'merge', String(prNumber), '--auto', `--${MERGE_METHOD}`])
    return 'armed'
  } catch (err) {
    const message = errorText(err)
    if (/clean status|already mergeable|auto[- ]merge is not allowed/i.test(message)) {
      let rollup: CommitRollup | null = existingRollup ?? null
      if (!rollup) {
        try {
          rollup = readCommitRollup(headRefOid)
        } catch (rollupErr) {
          log(
            `Warning: PR #${prNumber} could not enable --auto (${message.split('\n')[0]}), and could not verify checks for direct merge: ${errorText(rollupErr).split('\n')[0]}`,
          )
          return 'failed'
        }
      }
      const blockers = rollup.checks.filter(
        (c) => c.bucket === 'fail' || c.bucket === 'cancelled' || c.bucket === 'pending',
      )
      if (blockers.length > 0) {
        log(
          `Refusing direct merge fallback on PR #${prNumber} (${headRefOid.slice(0, 7)}): non-passing check(s) present (${blockers.map((c) => `${c.name}:${c.bucket}`).join(', ')}). Waiting for checks to settle.`,
        )
        return 'waiting'
      }
      if (REQUIRE_CHECKS && rollup.checks.length === 0) {
        log(
          `Refusing direct merge fallback on PR #${prNumber} (${headRefOid.slice(0, 7)}): zero non-ignored status checks reported while require_checks=true. Waiting for CI checks to register.`,
        )
        return 'waiting'
      }
      log(
        `PR #${prNumber} has ${rollup.checks.length} passing check(s) with zero failing/cancelled/pending checks; merging directly (--${MERGE_METHOD} --delete-branch --match-head-commit ${headRefOid}).`,
      )
      try {
        gh([
          'pr',
          'merge',
          String(prNumber),
          `--${MERGE_METHOD}`,
          '--delete-branch',
          '--match-head-commit',
          headRefOid,
        ])
        return 'merged'
      } catch (mergeErr) {
        log(`Warning: direct merge fallback failed on PR #${prNumber}: ${errorText(mergeErr).split('\n')[0]}`)
        return 'failed'
      }
    }
    log(`Warning: could not enable auto-merge on PR #${prNumber}: ${message.split('\n')[0]}`)
    return 'failed'
  }
}

async function directMergePr(
  prNumber: PrNumber,
  headRefOid: string,
  depth = 0,
): Promise<'acted' | 'evicted' | 'released'> {
  logAction(`direct merge PR #${prNumber} (--${MERGE_METHOD} --delete-branch --match-head-commit ${headRefOid})`)
  if (DRY_RUN) return 'acted'
  try {
    gh([
      'pr',
      'merge',
      String(prNumber),
      `--${MERGE_METHOD}`,
      '--delete-branch',
      '--match-head-commit',
      headRefOid,
    ])
  } catch (err) {
    const message = errorText(err)
    log(`Direct merge failed for PR #${prNumber} (${headRefOid.slice(0, 7)}): ${message.split('\n')[0]}`)
    if (/403|forbidden|resource not accessible|permission|not authorized|must have write access/i.test(message)) {
      throw err
    }
    let isConflicting = /conflict|not mergeable|merge conflict/i.test(message)
    if (!isConflicting) {
      try {
        const current = ghJson<{ mergeable: string; mergeStateStatus: string }>([
          'pr',
          'view',
          String(prNumber),
          '--json',
          'mergeable,mergeStateStatus',
        ])
        if (current.mergeable === 'CONFLICTING' || current.mergeStateStatus === 'DIRTY') {
          isConflicting = true
        }
      } catch {
        // Unable to inspect mergeability; release claim so next pass retries.
      }
    }
    if (isConflicting) {
      await evict(
        prNumber,
        `Direct merge onto \`${TARGET_BRANCH}\` failed because the PR is conflicting. Resolve the conflict manually, then re-add \`${READY_LABEL}\`.`,
        'conflict',
        headRefOid,
        depth,
        true,
      )
      return 'evicted'
    }
    log(`Releasing "${PROCESSING_LABEL}" on PR #${prNumber} so the next pass retries direct merge.`)
    removeLabel(prNumber, PROCESSING_LABEL)
    return 'released'
  }
  log(`Directly merged PR #${prNumber} (--${MERGE_METHOD}, head=${headRefOid.slice(0, 7)}).`)
  removeLabel(prNumber, PROCESSING_LABEL)
  removeLabel(prNumber, READY_LABEL)
  await dequeue(depth + 1, String(prNumber))
  return 'acted'
}

function disableAutoMerge(prNumber: PrNumber): boolean {
  logAction(`disable auto-merge on PR #${prNumber}`)
  if (DRY_RUN) return true
  try {
    gh(['pr', 'merge', String(prNumber), '--disable-auto'])
    return true
  } catch (err) {
    log(`Warning: could not disable auto-merge on PR #${prNumber}: ${errorText(err).split('\n')[0]}`)
    return false
  }
}

function getLatestLabelTimestamp(prNumber: PrNumber, labelName: string): string | null {
  const events = ghPaginatedJson(`repos/${REPO}/issues/${prNumber}/timeline?per_page=100`)
  let latest: string | null = null
  for (const e of events) {
    if (e.event === 'labeled' && e.label?.name === labelName && e.created_at) {
      if (latest === null || compareIsoDates(e.created_at, latest) >= 0) {
        latest = e.created_at
      }
    }
  }
  return latest
}

function getClaimedAt(prNumber: PrNumber, committedDate: string | null, fallback: string): string {
  let labeledAt: string | null = null
  try {
    labeledAt = getLatestLabelTimestamp(prNumber, PROCESSING_LABEL)
  } catch (err) {
    log(
      `Warning: could not read timeline for PR #${prNumber}: ${errorText(err).split('\n')[0]}. Using commit date/createdAt.`,
    )
  }
  const candidates = [labeledAt, committedDate].filter((v): v is string => Boolean(v))
  if (candidates.length === 0) return fallback
  return candidates.reduce((best, cur) => (compareIsoDates(cur, best) > 0 ? cur : best))
}

const COMMIT_ROLLUP_QUERY = `
query($owner: String!, $name: String!, $sha: GitObjectID!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    object(oid: $sha) {
      ... on Commit {
        oid
        committedDate
        statusCheckRollup {
          contexts(first: 100, after: $cursor) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              __typename
              ... on CheckRun {
                name
                status
                conclusion
                detailsUrl
              }
              ... on StatusContext {
                context
                state
                targetUrl
              }
            }
          }
        }
      }
    }
  }
}
`.trim()

function readCommitRollup(headRefOid: string): CommitRollup {
  const checks: EvaluatedCheck[] = []
  let committedDate: string | null = null
  let oid = headRefOid
  let cursor: string | null = null

  for (let page = 0; page < MAX_GRAPHQL_PAGES; page++) {
    const args = [
      'api',
      'graphql',
      '-f',
      `query=${COMMIT_ROLLUP_QUERY}`,
      '-F',
      `owner=${OWNER}`,
      '-F',
      `name=${REPO_NAME}`,
      '-F',
      `sha=${headRefOid}`,
    ]
    if (cursor) args.push('-f', `cursor=${cursor}`)

    const resp = ghJsonAsDefaultToken<RollupGraphQLResponse>(args)
    if (resp.errors && resp.errors.length > 0) {
      throw new Error(resp.errors.map((e) => e.message || 'GraphQL error').join('; '))
    }
    const commit = resp.data?.repository?.object
    if (!commit) {
      throw new Error(`Commit ${headRefOid} not found in ${REPO}`)
    }
    if (commit.oid) oid = commit.oid
    if (commit.committedDate) committedDate = commit.committedDate

    const contexts = commit.statusCheckRollup?.contexts
    for (const node of contexts?.nodes || []) {
      if (!node) continue
      const evaluated = classifyRollupNode(node)
      if (evaluated) checks.push(evaluated)
    }

    const pageInfo = contexts?.pageInfo
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break
    cursor = pageInfo.endCursor
  }

  return { oid, committedDate, checks }
}

/**
 * Strongly-consistent discovery of the PR that is landing on TARGET_BRANCH.
 * If >1 open PR carries PROCESSING_LABEL for TARGET_BRANCH, keeps the oldest by
 * createdAt (tie-break PR number) and cleans up extras.
 */
function findInFlightPr(): PrSnapshot | null {
  const issues = ghJson<RestIssue[]>([
    'api',
    `repos/${REPO}/issues?labels=${encodeURIComponent(PROCESSING_LABEL)}&state=open&per_page=20`,
  ])
  const prNumbers = issues.filter((issue) => Boolean(issue.pull_request)).map((issue) => issue.number)
  const matching: PrSnapshot[] = []
  for (const num of prNumbers) {
    try {
      const snap = viewPr(num)
      if (snap.state === 'OPEN' && snap.baseRefName === TARGET_BRANCH) matching.push(snap)
    } catch (err) {
      log(`Warning: could not load processing-labeled PR #${num}: ${errorText(err).split('\n')[0]}`)
    }
  }

  if (matching.length === 0) return null
  if (matching.length === 1) return matching[0]

  matching.sort((a, b) => compareIsoDates(a.createdAt, b.createdAt) || a.number - b.number)
  const [keeper, ...extras] = matching
  for (const extra of extras) {
    log(
      `Found multiple in-flight PRs targeting ${TARGET_BRANCH}; keeping oldest #${keeper.number} and cleaning up extra #${extra.number}.`,
    )
    disableAutoMerge(extra.number)
    removeLabel(extra.number, PROCESSING_LABEL)
  }
  return keeper
}

// ---- queue transitions ----

async function evict(
  prNumber: PrNumber,
  reason: string,
  evictReason: EvictReason,
  headRefOid: string,
  depth = 0,
  chainDequeue = true,
): Promise<void> {
  log(`Evicting PR #${prNumber} (${evictReason}): ${reason}`)
  disableAutoMerge(prNumber)
  removeLabel(prNumber, READY_LABEL)
  removeLabel(prNumber, PROCESSING_LABEL)
  addLabel(prNumber, REQUIRES_ACTION_LABEL)
  let sha = headRefOid
  if (!sha && !DRY_RUN) {
    try {
      sha = ghJson<{ headRefOid: string }>(['pr', 'view', String(prNumber), '--json', 'headRefOid']).headRefOid
    } catch {
      sha = ''
    }
  }
  const marker = `<!-- merge-queue:evicted head=${sha || 'unknown'} reason=${evictReason} -->`
  comment(
    prNumber,
    `${marker}\nRemoved from the merge queue: ${reason}\n\nFix the issue and re-add \`${READY_LABEL}\` to re-enter the queue.`,
  )
  if (chainDequeue) {
    await dequeue(depth + 1, String(prNumber))
  }
}

async function releaseBlocked(
  prNumber: PrNumber,
  blockLabel: string,
  autoMergeArmed: boolean,
  depth = 0,
): Promise<boolean> {
  if (autoMergeArmed && !disableAutoMerge(prNumber)) {
    log(
      `In-flight PR #${prNumber} is labeled \`${blockLabel}\` but its auto-merge could not be disabled. Keeping the claim so the next pass retries.`,
    )
    return false
  }
  log(`In-flight PR #${prNumber} is labeled \`${blockLabel}\`. Releasing the claim and advancing the queue.`)
  removeLabel(prNumber, PROCESSING_LABEL)
  comment(
    prNumber,
    `Paused by the merge queue: this PR is labeled \`${blockLabel}\`, so auto-merge was disabled. It keeps \`${READY_LABEL}\` and becomes eligible again once \`${blockLabel}\` is removed.`,
  )
  await dequeue(depth + 1, String(prNumber))
  return true
}

async function softRequeueToBack(prNumber: PrNumber, body: string, depth = 0): Promise<void> {
  disableAutoMerge(prNumber)
  removeLabel(prNumber, PROCESSING_LABEL)
  comment(prNumber, body)
  await dequeue(depth + 1, String(prNumber))
}

async function rerunCancelledChecks(
  prNumber: PrNumber,
  headRefOid: string,
  cancelled: EvaluatedCheck[],
  depth = 0,
): Promise<'idle' | 'acted' | 'waiting'> {
  const names = cancelled.map((c) => c.name).join(', ')
  const runIds = [
    ...new Set(cancelled.map((c) => (c.link.match(/\/actions\/runs\/(\d+)/) || [])[1]).filter(Boolean)),
  ]
  if (runIds.length === 0) {
    log(
      `Cancelled check(s) on PR #${prNumber} (${names}), but no workflow run id could be resolved from their links. Waiting for watchdog.`,
    )
    return 'waiting'
  }

  let runs: WorkflowRunItem[]
  try {
    const resp = ghJsonAsDefaultToken<WorkflowRunsResponse>([
      'api',
      `repos/${REPO}/actions/runs?head_sha=${encodeURIComponent(headRefOid)}&per_page=100`,
    ])
    runs = resp.workflow_runs || []
  } catch (err) {
    log(
      `Warning: could not list workflow runs for PR #${prNumber} (${headRefOid.slice(0, 7)}): ${errorText(err).split('\n')[0]}. Waiting for next pass.`,
    )
    return 'waiting'
  }

  const wanted = new Set(runIds)
  const matched = runs.filter((r) => wanted.has(String(r.id)))
  if (matched.length === 0) {
    log(
      `Cancelled check(s) on PR #${prNumber} (${names}), but run id(s) [${runIds.join(', ')}] were not found for head ${headRefOid.slice(0, 7)}. Waiting for next pass.`,
    )
    return 'waiting'
  }

  const inProgress = matched.filter((r) => r.status !== 'completed')
  if (inProgress.length > 0) {
    log(
      `Workflow run(s) [${inProgress.map((r) => `${r.id}:${r.status}`).join(', ')}] for PR #${prNumber} are already underway. Waiting for completion.`,
    )
    return 'waiting'
  }

  const exhausted = matched.filter((r) => (r.run_attempt ?? 1) > MAX_CHECK_RERUN_ATTEMPTS)
  if (exhausted.length > 0) {
    await evict(
      prNumber,
      `Check(s) kept ending cancelled (timeout or concurrency cancellation) after ${MAX_CHECK_RERUN_ATTEMPTS} re-run attempt(s) (${MAX_CHECK_RERUN_ATTEMPTS + 1} total attempts): ${names}. Check job timeouts or concurrency settings, then re-add \`${READY_LABEL}\`.`,
      'checks_cancelled',
      headRefOid,
      depth,
      true,
    )
    return 'idle'
  }

  let started = 0
  for (const run of matched) {
    const attempt = run.run_attempt ?? 1
    logAction(
      `re-run cancelled workflow run ${run.id} (run_attempt=${attempt}, max reruns=${MAX_CHECK_RERUN_ATTEMPTS}) for PR #${prNumber}: ${names}`,
    )
    if (DRY_RUN) continue
    try {
      ghAsDefaultToken(['run', 'rerun', String(run.id), '--failed'])
      started++
    } catch (err) {
      log(
        `Warning: could not re-run workflow run ${run.id}: ${errorText(err).split('\n')[0]}. Ensure the calling job has \`actions: write\`.`,
      )
    }
  }

  return started > 0 || DRY_RUN ? 'acted' : 'waiting'
}

// ---- rebase & force-with-lease path ----

async function waitForHeadOid(prNumber: PrNumber, newHead: string, fallbackStep: string): Promise<void> {
  let settled = false
  for (let attempt = 0; attempt < UPDATE_BRANCH_POLL_ATTEMPTS; attempt++) {
    const current = ghJson<{ headRefOid: string }>([
      'pr',
      'view',
      String(prNumber),
      '--json',
      'headRefOid',
    ]).headRefOid
    if (current === newHead) {
      settled = true
      break
    }
    if (attempt + 1 < UPDATE_BRANCH_POLL_ATTEMPTS) {
      await sleep(UPDATE_BRANCH_POLL_INTERVAL_MS)
    }
  }
  if (!settled) {
    log(
      `Warning: GitHub headRefOid for PR #${prNumber} did not match ${newHead.slice(0, 7)} within ${(UPDATE_BRANCH_POLL_ATTEMPTS * UPDATE_BRANCH_POLL_INTERVAL_MS) / 1000}s; ${fallbackStep}.`,
    )
  }
}

async function syncBranchAndWatch(
  prNumber: PrNumber,
  snap: PrSnapshot,
  depth = 0,
): Promise<'acted' | 'waiting' | 'evicted' | 'released' | 'merged'> {
  if (isForkPr(snap)) {
    const headDesc =
      snap.headRepository && snap.headRepositoryOwner
        ? `${snap.headRepositoryOwner.login}/${snap.headRepository.name}`
        : 'fork repository'
    await evict(
      prNumber,
      `Fork pull requests (\`${headDesc}\`) cannot be rebased by the merge queue. Rebase against \`${TARGET_BRANCH}\` manually or open a branch in \`${REPO}\`, then re-add \`${READY_LABEL}\`.`,
      'fork_pr',
      snap.headRefOid,
      depth,
      true,
    )
    return 'evicted'
  }

  let autoMergeDisarmed = false
  if (snap.autoMergeRequest && snap.mergeStateStatus === 'BEHIND') {
    if (!disableAutoMerge(prNumber)) {
      log(`Could not disable auto-merge on PR #${prNumber} before rebasing. Keeping claim so the next pass retries.`)
      return 'waiting'
    }
    autoMergeDisarmed = true
  }

  if (DRY_RUN) {
    if (snap.autoMergeRequest && !autoMergeDisarmed) {
      disableAutoMerge(prNumber)
    }
    logAction(`rebase PR #${prNumber} (${snap.headRefName}) onto ${TARGET_BRANCH} and force-with-lease push`)
    if (!REQUIRE_CHECKS) {
      return await directMergePr(prNumber, snap.headRefOid, depth)
    }
    enableAutoMerge(prNumber, snap.headRefOid)
    return 'acted'
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'mq-rebase-'))
  try {
    const serverUrl = (process.env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '')
    const remoteUrl = process.env.MQ_GIT_REMOTE_URL || `${serverUrl}/${REPO}.git`
    git(tmpDir, ['init', '--quiet'])
    git(tmpDir, ['remote', 'add', 'origin', remoteUrl])
    git(tmpDir, ['config', 'user.name', 'merge-queue[bot]'])
    git(tmpDir, ['config', 'user.email', 'merge-queue[bot]@users.noreply.github.com'])
    git(
      tmpDir,
      [
        'fetch',
        '--no-tags',
        'origin',
        `refs/heads/${TARGET_BRANCH}:refs/remotes/origin/${TARGET_BRANCH}`,
        `refs/heads/${snap.headRefName}:refs/remotes/origin/${snap.headRefName}`,
      ],
      { auth: true },
    )

    const targetRef = `refs/remotes/origin/${TARGET_BRANCH}`
    const headRef = `refs/remotes/origin/${snap.headRefName}`
    const oldHead = git(tmpDir, ['rev-parse', headRef])

    if (isGitAncestor(tmpDir, targetRef, headRef)) {
      log(`PR #${prNumber} is already up to date with ${TARGET_BRANCH} (skipping rebase).`)
      const mergeable = await resolveMergeable(prNumber, snap.mergeable)
      if (mergeable === 'CONFLICTING') {
        await evict(
          prNumber,
          `PR #${prNumber} is reported CONFLICTING against \`${TARGET_BRANCH}\` by GitHub. Resolve the conflict manually, then re-add \`${READY_LABEL}\`.`,
          'conflict',
          oldHead,
          depth,
          true,
        )
        return 'evicted'
      }
      if (!REQUIRE_CHECKS) {
        return await directMergePr(prNumber, oldHead, depth)
      }
      if (!snap.autoMergeRequest || autoMergeDisarmed) {
        const armRes = enableAutoMerge(prNumber, oldHead)
        if (armRes === 'merged') {
          removeLabel(prNumber, PROCESSING_LABEL)
          removeLabel(prNumber, READY_LABEL)
          await dequeue(depth + 1, String(prNumber))
          return 'merged'
        }
        if (armRes === 'armed') {
          snap.autoMergeRequest = { enabledBy: 'queue' }
        }
      }
      return 'waiting'
    }

    // Disarm auto-merge before rebasing if not already disarmed above.
    if (snap.autoMergeRequest && !autoMergeDisarmed) {
      if (!disableAutoMerge(prNumber)) {
        log(`Could not disable auto-merge on PR #${prNumber} before rebasing. Keeping claim so the next pass retries.`)
        return 'waiting'
      }
      autoMergeDisarmed = true
    }

    git(tmpDir, ['checkout', '--quiet', '--detach', headRef])
    const oldIds = VERIFY_PATCH_ID ? patchIdsOfRange(tmpDir, targetRef, 'HEAD') : null

    const rebaseRes = tryGit(tmpDir, ['rebase', targetRef])
    if (!rebaseRes.ok) {
      const unmerged = tryGit(tmpDir, ['diff', '--name-only', '--diff-filter=U'])
      const conflictFiles = unmerged.ok
        ? unmerged.stdout
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
        : []
      tryGit(tmpDir, ['rebase', '--abort'])
      const detail =
        conflictFiles.length > 0
          ? `Conflicting files:\n${conflictFiles.map((file) => `- \`${file}\``).join('\n')}`
          : `Git rebase error: ${sanitizeSecret(rebaseRes.stderr || rebaseRes.stdout).split('\n')[0]}`
      await evict(
        prNumber,
        `Rebase onto \`${TARGET_BRANCH}\` conflicted.\n\n${detail}\n\nResolve the conflict locally, force-push your branch, and re-add \`${READY_LABEL}\`.`,
        'conflict',
        oldHead,
        depth,
        true,
      )
      return 'evicted'
    }

    const newHead = git(tmpDir, ['rev-parse', 'HEAD'])

    if (VERIFY_PATCH_ID && oldIds) {
      const newIds = patchIdsOfRange(tmpDir, targetRef, 'HEAD')
      if (oldIds.patchId !== newIds.patchId && oldIds.patchIdU0 !== newIds.patchIdU0) {
        log(
          `Refusing to push PR #${prNumber}: rebase changed zero-context patch-id (${oldIds.patchId} -> ${newIds.patchId}, u0 ${oldIds.patchIdU0} -> ${newIds.patchIdU0}).`,
        )
        await evict(
          prNumber,
          `Rebase onto \`${TARGET_BRANCH}\` changed zero-context patch-id; re-verify/re-capture evidence on updated branch before re-queueing.\n\n- patch-id: \`${oldIds.patchId}\` -> \`${newIds.patchId}\`\n- patch-id (u0): \`${oldIds.patchIdU0}\` -> \`${newIds.patchIdU0}\``,
          'patch_changed',
          oldHead,
          depth,
          true,
        )
        return 'evicted'
      }
    }

    const pushRes = tryGit(
      tmpDir,
      [
        'push',
        `--force-with-lease=refs/heads/${snap.headRefName}:${oldHead}`,
        'origin',
        `HEAD:refs/heads/${snap.headRefName}`,
      ],
      { auth: true },
    )
    if (!pushRes.ok) {
      const pushErr = sanitizeSecret(pushRes.stderr || pushRes.stdout)
      if (/stale info|rejected|non-fast-forward|fetch first/i.test(pushErr)) {
        log(
          `Force-with-lease push rejected for PR #${prNumber} (branch moved concurrently). Releasing claim for next pass: ${pushErr.split('\n')[0]}`,
        )
        removeLabel(prNumber, PROCESSING_LABEL)
        return 'released'
      }
      throw new Error(`git push --force-with-lease failed for PR #${prNumber}: ${pushErr}`)
    }

    await waitForHeadOid(prNumber, newHead, REQUIRE_CHECKS ? 'arming auto-merge anyway' : 'attempting direct merge anyway')

    if (!REQUIRE_CHECKS) {
      log(`Rebased PR #${prNumber} onto ${TARGET_BRANCH}: ${oldHead.slice(0, 7)} -> ${newHead.slice(0, 7)}.`)
      return await directMergePr(prNumber, newHead, depth)
    }

    const armRes = enableAutoMerge(prNumber, newHead)
    if (armRes === 'merged') {
      removeLabel(prNumber, PROCESSING_LABEL)
      removeLabel(prNumber, READY_LABEL)
      await dequeue(depth + 1, String(prNumber))
      return 'merged'
    }
    log(`Rebased PR #${prNumber} onto ${TARGET_BRANCH}: ${oldHead.slice(0, 7)} -> ${newHead.slice(0, 7)}.`)
    return 'acted'
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

// ---- admissions ----

function listOpenPrs(label: string): PrSnapshot[] {
  return ghJson<PrSnapshot[]>([
    'pr',
    'list',
    '--state',
    'open',
    '--base',
    TARGET_BRANCH,
    '--label',
    label,
    '--limit',
    '100',
    '--json',
    PR_VIEW_FIELDS,
  ])
}

function readySinceOf(pr: PrSnapshot): string {
  return getLatestLabelTimestamp(pr.number, READY_LABEL) ?? pr.createdAt
}

function isHeldByPeople(pr: PrSnapshot): boolean {
  return (
    findBlockLabel(pr.labels, BLOCK_LABELS) !== null ||
    pr.isDraft ||
    (REQUIRE_REVIEW && (pr.reviewDecision === 'CHANGES_REQUESTED' || pr.reviewDecision === 'REVIEW_REQUIRED'))
  )
}

/** The entry decides for a coordinated PR; labels decide only for a PR nobody coordinates. */
function mayLand(pr: PrSnapshot, entry: Entry | undefined): boolean {
  const labels = labelNamesOf(pr.labels)
  if (entry) return entry.phase === 'committed' && !labels.includes(REQUIRES_ACTION_LABEL)
  return labels.includes(READY_LABEL) && !isPreparing(labels)
}

function participantOf(pr: PrSnapshot, entry: Entry | undefined): Participant {
  const labels = labelNamesOf(pr.labels)
  const phase: Phase = isHeldByPeople(pr) ? 'away' : (entry?.phase ?? (mayLand(pr, entry) ? 'committed' : 'verifying'))
  return {
    pr: pr.number,
    head: pr.headRefOid,
    at: entry?.enteredAt ?? readySinceOf(pr),
    key: entry?.key ?? `${REPO}/${pr.number}`,
    phase,
    express: isExpressPr(labels, entry),
  }
}

interface QueuePlan {
  readonly turns: readonly { readonly pr: PrSnapshot; readonly at: string }[]
  readonly waits: ReadonlyMap<number, readonly number[]>
  readonly notLanding: ReadonlySet<number>
}

function rebaseAdmitted(dir: string, pr: PrSnapshot, target: string): string | null {
  git(dir, ['checkout', '--quiet', '--detach', pr.headRefOid])
  const before = patchIdsOfRange(dir, target, 'HEAD')
  if (!tryGit(dir, ['rebase', target]).ok) {
    tryGit(dir, ['rebase', '--abort'])
    return null
  }
  if (!samePatch(before, patchIdsOfRange(dir, target, 'HEAD'))) return null
  const head = git(dir, ['rev-parse', 'HEAD'])
  const branch = `refs/heads/${pr.headRefName}`
  const pushed = tryGit(dir, ['push', `--force-with-lease=${branch}:${pr.headRefOid}`, 'origin', `HEAD:${branch}`], {
    auth: true,
  })
  if (pushed.ok) return head
  log(`PR #${pr.number} moved while it was being rebased; its next push recomputes the admission.`)
  return pr.headRefOid
}

const idleMinutesSince = (...times: readonly string[]): number =>
  (Date.now() - Math.max(...times.map((at) => Date.parse(at)))) / 60000

/**
 * Orders the queue and, whenever a coordinated PR or an open express PR could make another PR wait, compares
 * every branch again and publishes who may go on. Runs on every queue event, so a new commit on any
 * taking-part branch is compared afresh. A landed bug PR keeps holding conflicting coordinated PRs back
 * while its entry exists.
 */
async function planQueue(): Promise<QueuePlan> {
  const ready = listOpenPrs(READY_LABEL)
  const labelledExpress = ready.length > 0 && PRIORITY_LABEL !== '' ? listOpenPrs(PRIORITY_LABEL) : []
  const expressOpen = labelledExpress.some((pr) => isExpressPr(labelNamesOf(pr.labels), undefined))
  const comparesBranches = ready.some((pr) => {
    const labels = labelNamesOf(pr.labels)
    const coordinated = isPreparing(labels) || hasLabel(labels, COORDINATED_LABEL)
    return coordinated || (expressOpen && !isExpressPr(labels, undefined))
  })
  if (!comparesBranches) {
    const turns = ready
      .map((pr) => ({ pr, own: participantOf(pr, undefined) }))
      .sort((a, b) => compareTurn(a.own, b.own))
      .map(({ pr, own }) => ({ pr, at: own.at }))
    return { turns, waits: new Map(), notLanding: new Set() }
  }

  const known = new Map(ready.map((pr) => [pr.number, pr]))
  for (const pr of labelledExpress) known.set(pr.number, pr)

  const dir = mkdtempSync(join(tmpdir(), 'mq-admission-'))
  try {
    const serverUrl = (process.env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '')
    git(dir, ['init', '--quiet'])
    git(dir, ['remote', 'add', 'origin', process.env.MQ_GIT_REMOTE_URL || `${serverUrl}/${REPO}.git`])
    git(dir, ['config', 'user.name', 'merge-queue[bot]'])
    git(dir, ['config', 'user.email', 'merge-queue[bot]@users.noreply.github.com'])
    const target = `refs/remotes/origin/${TARGET_BRANCH}`
    git(
      dir,
      [
        'fetch',
        '--no-tags',
        'origin',
        `refs/heads/${TARGET_BRANCH}:${target}`,
        `+${ENTRY_REF_PREFIX}*:${ENTRY_REF_PREFIX}*`,
        '+refs/merge-queue/*:refs/merge-queue/*',
      ],
      { auth: true },
    )
    const entries = new Map<number, Entry>()
    const settling: Settling[] = []
    const settleIfLanded = (pr: PrSnapshot, entry: Entry | undefined): void => {
      if (pr.state !== 'MERGED' || !entry?.bug || idleMinutesSince(entry.updatedAt) >= STALE_AFTER_MINUTES) return
      const landedAs = pr.mergeCommit?.oid
      if (landedAs === undefined) throw new Error(`GitHub does not report the merge commit of PR #${pr.number} yet`)
      if (!tryGit(dir, ['cat-file', '-e', landedAs]).ok) {
        git(dir, ['fetch', '--no-tags', 'origin', `refs/heads/${TARGET_BRANCH}:${target}`], { auth: true })
      }
      settling.push(settlingOf(dir, pr.number, landedAs))
    }
    for (const entry of readEntries(dir, (name) => log(`Ignoring unreadable queue entry ${name}.`))) {
      if (!known.has(entry.pr)) {
        const pr = viewPr(entry.pr)
        if (pr.baseRefName !== TARGET_BRANCH) continue
        settleIfLanded(pr, entry)
        if (pr.state !== 'OPEN') continue
        known.set(pr.number, pr)
      }
      entries.set(entry.pr, entry)
    }

    const snaps = new Map<number, PrSnapshot>()
    const participants: Participant[] = []
    for (const pr of known.values()) {
      const entry = entries.get(pr.number)
      const labels = labelNamesOf(pr.labels)
      if (!entry && !labels.includes(READY_LABEL) && !isExpressPr(labels, undefined)) continue
      const source = isForkPr(pr) ? `refs/pull/${pr.number}/head` : `refs/heads/${pr.headRefName}`
      const fetched = tryGit(dir, ['fetch', '--no-tags', 'origin', source], { auth: true })
      if (!fetched.ok) {
        // The PR list can still show a PR that has just landed and lost its branch.
        const now = viewPr(pr.number)
        settleIfLanded(now, entry)
        if (now.state !== 'OPEN') continue
        throw new Error(`git fetch of PR #${pr.number} failed: ${sanitizeSecret(fetched.stderr)}`)
      }
      const head = git(dir, ['rev-parse', 'FETCH_HEAD'])
      const snap = { ...pr, headRefOid: head }
      const own = participantOf(snap, entry)
      const idleMinutes = idleMinutesSince(entry?.updatedAt ?? own.at, git(dir, ['log', '-1', '--format=%cI', head]))
      const lapsed = own.phase === 'verifying' && idleMinutes >= STALE_AFTER_MINUTES
      if (lapsed) log(`PR #${pr.number} shows no activity for ${Math.round(idleMinutes)}m; it keeps its number but holds nobody back.`)
      snaps.set(pr.number, snap)
      participants.push(lapsed ? { ...own, phase: 'away' } : own)
    }

    const comparer = new BranchComparer(dir, target)
    const queued = decide(participants, (a, b) => comparer.clash(a.head, b.head))
    const waits = new Map(
      participants.map((own) => {
        const unsettled = entries.has(own.pr) ? settling.filter((bug) => bug.conflictsWith(own.head)) : []
        return [own.pr, [...unsettled.map((bug) => bug.pr), ...(queued.get(own.pr) ?? [])]] as const
      }),
    )
    const before = readGrants(dir, TARGET_BRANCH)
    const grants: Record<string, Grant> = {}
    for (const own of participants) {
      const waitingFor = waits.get(own.pr) ?? []
      const state = waitingFor.length === 0 ? 'admitted' : 'waiting'
      let head = own.head
      let base: Grant['base'] = comparer.fitsTarget(head) ? 'clean' : 'conflict'
      const startsNow = own.phase === 'verifying' && state === 'admitted' && before[own.pr]?.state !== 'admitted'
      const snap = snaps.get(own.pr)
      if (snap && startsNow && entries.has(own.pr) && base === 'clean' && !isGitAncestor(dir, target, head)) {
        logAction(`rebase newly admitted PR #${own.pr} onto ${TARGET_BRANCH}`)
        if (!DRY_RUN) {
          const rebased = rebaseAdmitted(dir, snap, target)
          if (rebased === null) base = 'conflict'
          else head = rebased
        }
      }
      grants[own.pr] = { head, state, waitingFor, express: own.express, base }
      log(`PR #${own.pr}: ${state}${waitingFor.length > 0 ? ` for ${waitingFor.map((n) => `#${n}`).join(', ')}` : ''}, ${base} against ${TARGET_BRANCH}.`)
    }
    publishGrants(dir, target, before, grants)

    const turns = [...participants]
      .sort(compareTurn)
      .flatMap((own) => {
        const pr = snaps.get(own.pr)
        return pr && mayLand(pr, entries.get(own.pr)) ? [{ pr, at: own.at }] : []
      })
    const landing = new Set(turns.map(({ pr }) => pr.number).filter((pr) => (waits.get(pr) ?? []).length === 0))
    return { turns, waits, notLanding: new Set(participants.map((own) => own.pr).filter((pr) => !landing.has(pr))) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Plans the queue, then takes the landing slot away from a PR that is not committed or has to wait. */
async function planAndFindLanding(): Promise<{ readonly plan: QueuePlan; readonly inFlight: PrSnapshot | null }> {
  const plan = await planQueue()
  const inFlight = findInFlightPr()
  if (!inFlight || !plan.notLanding.has(inFlight.number)) return { plan, inFlight }
  if (inFlight.autoMergeRequest && !disableAutoMerge(inFlight.number)) return { plan, inFlight }
  log(`PR #${inFlight.number} may not land now; releasing the landing slot.`)
  removeLabel(inFlight.number, PROCESSING_LABEL)
  return { plan, inFlight: null }
}

function publishGrants(dir: string, target: string, before: Grants, grants: Grants): void {
  if (JSON.stringify(before) === JSON.stringify(grants)) return
  logAction(`publish admissions to ${admissionRef(TARGET_BRANCH)}`)
  if (DRY_RUN) return
  const commit = git(dir, ['commit-tree', `${target}^{tree}`, '-m', renderGrants(grants)])
  git(dir, ['push', '--force', 'origin', `${commit}:${admissionRef(TARGET_BRANCH)}`], { auth: true })
}

// ---- in-flight maintenance ----

async function maintainInFlight(prNumber: PrNumber, depth = 0): Promise<MaintainResult> {
  let snap: PrSnapshot
  try {
    snap = viewPr(prNumber)
  } catch (err) {
    log(
      `Could not load in-flight PR #${prNumber} (${errorText(err).split('\n')[0]}). Clearing claim so the queue can advance.`,
    )
    removeLabel(prNumber, PROCESSING_LABEL)
    await dequeue(depth + 1, String(prNumber))
    return { outcome: 'idle' }
  }

  if (snap.state !== 'OPEN') {
    log(`In-flight PR #${prNumber} is ${snap.state}. Clearing claim and advancing the queue.`)
    removeLabel(prNumber, PROCESSING_LABEL)
    await dequeue(depth + 1, String(prNumber))
    return { outcome: 'idle' }
  }

  const labelNames = labelNamesOf(snap.labels)
  if (!labelNames.includes(READY_LABEL)) {
    log(`In-flight PR #${prNumber} no longer has \`${READY_LABEL}\`. Disarming auto-merge and advancing the queue.`)
    disableAutoMerge(prNumber)
    removeLabel(prNumber, PROCESSING_LABEL)
    await dequeue(depth + 1, String(prNumber))
    return { outcome: 'idle' }
  }

  const inFlightBlockLabel = findBlockLabel(snap.labels, BLOCK_LABELS)
  if (inFlightBlockLabel) {
    const released = await releaseBlocked(prNumber, inFlightBlockLabel, Boolean(snap.autoMergeRequest), depth)
    return { outcome: released ? 'idle' : 'waiting', snap }
  }

  if (snap.isDraft) {
    await softRequeueToBack(
      prNumber,
      `Soft-requeued by the merge queue: this PR was converted to draft while in flight, and native auto-merge cannot complete a draft PR. It keeps \`${READY_LABEL}\` and becomes eligible again when marked ready for review.`,
      depth,
    )
    return { outcome: 'idle' }
  }

  if (REQUIRE_REVIEW) {
    if (snap.reviewDecision === 'CHANGES_REQUESTED') {
      await evict(
        prNumber,
        `A reviewer has requested changes (reviewDecision=CHANGES_REQUESTED), so native auto-merge can never complete this PR. Address the review (or have it dismissed), then re-add \`${READY_LABEL}\`.`,
        'review_blocked',
        snap.headRefOid,
        depth,
        true,
      )
      return { outcome: 'idle' }
    }
    if (snap.reviewDecision === 'REVIEW_REQUIRED') {
      await softRequeueToBack(
        prNumber,
        `Soft-requeued by the merge queue: this PR needs an approving review (reviewDecision=REVIEW_REQUIRED). It keeps \`${READY_LABEL}\` and yields this pass so another ready PR can proceed.`,
        depth,
      )
      return { outcome: 'idle' }
    }
  }

  const mergeable = await resolveMergeable(prNumber, snap.mergeable)
  const status = ghJson<PrStatus>([
    'pr',
    'view',
    String(prNumber),
    '--json',
    'mergeStateStatus,headRefOid,autoMergeRequest',
  ])
  const updatedSnap: PrSnapshot = {
    ...snap,
    mergeable,
    mergeStateStatus: status.mergeStateStatus,
    headRefOid: status.headRefOid,
    autoMergeRequest: status.autoMergeRequest,
  }

  const isConflictingOrDirty = mergeable === 'CONFLICTING' || status.mergeStateStatus === 'DIRTY'

  // Check authoritative git ancestry BEFORE trusting GitHub's CONFLICTING/DIRTY cache:
  // if origin/<target> is already an ancestor of head, GitHub's CONFLICTING/DIRTY is stale cache
  // and must never stamp a false conflict marker or evict.
  if (status.mergeStateStatus === 'BEHIND' || COMMAND === 'dequeue') {
    log(
      status.mergeStateStatus === 'BEHIND'
        ? `In-flight PR #${prNumber} is BEHIND \`${TARGET_BRANCH}\`. Rebasing onto latest \`${TARGET_BRANCH}\`.`
        : isConflictingOrDirty
          ? `In-flight PR #${prNumber} reports ${mergeable}/${status.mergeStateStatus}; checking authoritative git ancestry against \`${TARGET_BRANCH}\`.`
          : `Checking authoritative git ancestry of in-flight PR #${prNumber} against \`${TARGET_BRANCH}\`.`,
    )
    const syncOutcome = await syncBranchAndWatch(prNumber, updatedSnap, depth)
    if (syncOutcome === 'evicted' || syncOutcome === 'released' || syncOutcome === 'merged') {
      return { outcome: 'idle' }
    }
    if (syncOutcome === 'acted') return { outcome: 'acted', snap: updatedSnap }
    if (isConflictingOrDirty) {
      log(
        `In-flight PR #${prNumber} is already up to date with \`${TARGET_BRANCH}\` in git, but GitHub still reports ${mergeable}/${status.mergeStateStatus}. Waiting for GitHub mergeability cache to converge.`,
      )
      return { outcome: 'waiting', snap: updatedSnap, rollup: null }
    }
  }

  if (isConflictingOrDirty) {
    await evict(
      prNumber,
      `In-flight PR became CONFLICTING/DIRTY against \`${TARGET_BRANCH}\` (mergeable=${mergeable}, mergeStateStatus=${status.mergeStateStatus}). Resolve the conflict manually, then re-add \`${READY_LABEL}\`.`,
      'conflict',
      updatedSnap.headRefOid,
      depth,
      true,
    )
    return { outcome: 'idle' }
  }

  if (!REQUIRE_CHECKS) {
    log(`In-flight PR #${prNumber} is up to date and mergeable (require_checks=false). Executing direct merge.`)
    const mergeOutcome = await directMergePr(prNumber, updatedSnap.headRefOid, depth)
    return { outcome: mergeOutcome === 'acted' ? 'acted' : 'idle', snap: updatedSnap }
  }

  let rollup: CommitRollup | null = null
  try {
    rollup = readCommitRollup(updatedSnap.headRefOid)
  } catch (err) {
    log(
      `Could not read status checks for PR #${prNumber} (${updatedSnap.headRefOid.slice(0, 7)}): ${errorText(err).split('\n')[0]}. Leaving the claim for a later pass.`,
    )
    return { outcome: 'waiting', snap: updatedSnap, rollup: null }
  }

  const failing = rollup.checks.filter((c) => c.bucket === 'fail')
  const cancelled = rollup.checks.filter((c) => c.bucket === 'cancelled')
  const pending = rollup.checks.filter((c) => c.bucket === 'pending')

  if (failing.length > 0) {
    const names = failing.map((c) => c.name).join(', ')
    await evict(
      prNumber,
      `Check(s) failed after updating with \`${TARGET_BRANCH}\`: ${names}. Fix the failing check(s), then re-add \`${READY_LABEL}\`.`,
      'checks_failed',
      updatedSnap.headRefOid,
      depth,
      true,
    )
    return { outcome: 'idle' }
  }

  if (cancelled.length > 0) {
    if (pending.length > 0) {
      log(
        `Check(s) ended cancelled on PR #${prNumber} (${cancelled.map((c) => c.name).join(', ')}) but ${pending.length} check(s) are still pending. Waiting for the set to settle.`,
      )
      return { outcome: 'waiting', snap: updatedSnap, rollup }
    }
    const rerunOutcome = await rerunCancelledChecks(prNumber, updatedSnap.headRefOid, cancelled, depth)
    return { outcome: rerunOutcome, snap: updatedSnap, rollup }
  }

  if (!updatedSnap.autoMergeRequest) {
    log(`In-flight PR #${prNumber} has no active auto-merge request. Enabling auto-merge.`)
    const armRes = enableAutoMerge(prNumber, updatedSnap.headRefOid, rollup)
    if (armRes === 'merged') {
      removeLabel(prNumber, PROCESSING_LABEL)
      removeLabel(prNumber, READY_LABEL)
      await dequeue(depth + 1, String(prNumber))
      return { outcome: 'idle' }
    }
  } else {
    log(
      `In-flight PR #${prNumber} is still valid (mergeStateStatus=${updatedSnap.mergeStateStatus}, head=${updatedSnap.headRefOid.slice(0, 7)}, pending=${pending.length}). Waiting on native auto-merge.`,
    )
  }
  return { outcome: 'waiting', snap: updatedSnap, rollup }
}

// ---- commands ----

async function dequeue(depth = 0, excludePr = ''): Promise<void> {
  if (depth > MAX_DEQUEUE_RECURSION_DEPTH) {
    log(
      `Reached max recursion depth (${MAX_DEQUEUE_RECURSION_DEPTH}) of dequeue<->evict calls in a single run -- stopping here. Next trigger will continue.`,
    )
    return
  }

  const {
    plan: { turns, waits },
    inFlight,
  } = await planAndFindLanding()
  if (inFlight) {
    if (DRY_RUN && depth > 0) {
      log(`[dry-run] claim on PR #${inFlight.number} would have been released by the previous step; stopping re-entry.`)
      return
    }
    if (excludePr && String(inFlight.number) === String(excludePr) && depth > 0) {
      log(
        `Warning: PR #${inFlight.number} still carries "${PROCESSING_LABEL}" immediately after release; stopping re-entry.`,
      )
      return
    }
    log(`Already in flight: PR #${inFlight.number}. Re-evaluating instead of no-op'ing.`)
    await maintainInFlight(inFlight.number, depth)
    return
  }

  const candidates = turns.filter(({ pr }) => String(pr.number) !== String(excludePr))
  if (candidates.length === 0) {
    log(
      turns.length > 0
        ? `Queue is empty apart from just-released PR #${excludePr} (excluded this pass; search index lags label changes).`
        : 'Queue is empty.',
    )
    return
  }

  if (depth === 0) {
    log(`Landing order: ${candidates.map(({ pr }) => `#${pr.number}`).join(', ')}`)
  }

  // Disarm auto-merge on every blocked candidate immediately.
  for (const { pr: item } of candidates) {
    if (item.autoMergeRequest && findBlockLabel(item.labels, BLOCK_LABELS)) {
      disableAutoMerge(item.number)
    }
  }

  for (const { pr: next, at } of candidates) {
    const blockLabel = findBlockLabel(next.labels, BLOCK_LABELS)
    if (blockLabel) {
      log(
        `Skipping PR #${next.number} "${next.title}": labeled \`${blockLabel}\`. It stays queued and becomes eligible once removed.`,
      )
      continue
    }
    if (next.isDraft) {
      log(
        `Skipping PR #${next.number} "${next.title}": still a draft. It stays queued and becomes eligible when marked ready for review.`,
      )
      continue
    }
    if (REQUIRE_REVIEW) {
      if (next.reviewDecision === 'CHANGES_REQUESTED') {
        await evict(
          next.number,
          `A reviewer has requested changes (reviewDecision=CHANGES_REQUESTED), so native auto-merge can never complete this PR. Address the review (or have it dismissed), then re-add \`${READY_LABEL}\`.`,
          'review_blocked',
          next.headRefOid,
          depth,
          false,
        )
        continue
      }
      if (next.reviewDecision === 'REVIEW_REQUIRED') {
        log(
          `Skipping PR #${next.number} "${next.title}": reviewDecision=REVIEW_REQUIRED. It stays queued and becomes eligible once approved.`,
        )
        continue
      }
    }
    if (isForkPr(next)) {
      const headDesc =
        next.headRepository && next.headRepositoryOwner
          ? `${next.headRepositoryOwner.login}/${next.headRepository.name}`
          : 'fork repository'
      await evict(
        next.number,
        `Fork pull requests (\`${headDesc}\`) cannot be rebased by the merge queue. Rebase against \`${TARGET_BRANCH}\` manually or open a branch in \`${REPO}\`, then re-add \`${READY_LABEL}\`.`,
        'fork_pr',
        next.headRefOid,
        depth,
        false,
      )
      continue
    }

    const waitingFor = waits.get(next.number) ?? []
    if (waitingFor.length > 0) {
      log(`Skipping PR #${next.number} "${next.title}": it conflicts with ${waitingFor.map((n) => `#${n}`).join(', ')}, which must land first.`)
      continue
    }

    log(`Dequeuing PR #${next.number} "${next.title}" (queued since ${at})`)
    addLabel(next.number, PROCESSING_LABEL)
    await syncBranchAndWatch(next.number, next, depth)
    return
  }

  log(
    `No eligible PRs: every ready-labeled PR targeting ${TARGET_BRANCH} is blocked, a draft, awaiting review, or behind a conflicting PR. Queue stays idle.`,
  )
}

async function checkCompletion(): Promise<void> {
  const { inFlight } = await planAndFindLanding()
  if (!inFlight) {
    log('Nothing in flight. Nothing to do.')
    return
  }
  await maintainInFlight(inFlight.number)
}

async function cleanup(): Promise<void> {
  if (!EVENT_PR_NUMBER) {
    log('No MQ_EVENT_PR_NUMBER provided. Nothing to do.')
    return
  }

  let snap: PrSnapshot
  try {
    snap = viewPr(EVENT_PR_NUMBER)
  } catch (err) {
    log(`Could not load PR #${EVENT_PR_NUMBER} for cleanup: ${errorText(err).split('\n')[0]}`)
    return
  }

  if (snap.baseRefName !== TARGET_BRANCH) {
    log(`PR #${EVENT_PR_NUMBER} targets "${snap.baseRefName}", not "${TARGET_BRANCH}". Nothing to do.`)
    return
  }

  const labelNames = labelNamesOf(snap.labels)
  const hasProcessing = labelNames.includes(PROCESSING_LABEL)

  if (EVENT_ACTION === 'closed') {
    log(`In-flight PR #${EVENT_PR_NUMBER} closed/merged. Cleaning up queue labels and advancing the queue.`)
    if (hasProcessing) removeLabel(EVENT_PR_NUMBER, PROCESSING_LABEL)
    if (labelNames.includes(READY_LABEL)) removeLabel(EVENT_PR_NUMBER, READY_LABEL)
    await dequeue(0, String(EVENT_PR_NUMBER))
    return
  }

  if (!hasProcessing) {
    log(`PR #${EVENT_PR_NUMBER} does not carry "${PROCESSING_LABEL}". Nothing to do.`)
    return
  }

  if (EVENT_ACTION === 'synchronize') {
    await planQueue()
    log(`Synchronize on in-flight PR #${EVENT_PR_NUMBER}; head is ${snap.headRefOid.slice(0, 7)}.`)
    if (DRY_RUN) return
    const blockLabel = findBlockLabel(snap.labels, BLOCK_LABELS)
    if (blockLabel) {
      await releaseBlocked(EVENT_PR_NUMBER, blockLabel, Boolean(snap.autoMergeRequest))
    }
    return
  }

  if (EVENT_ACTION === 'labeled') {
    const blockLabel = findBlockLabel(snap.labels, BLOCK_LABELS)
    if (blockLabel) {
      await releaseBlocked(EVENT_PR_NUMBER, blockLabel, Boolean(snap.autoMergeRequest))
    } else {
      log(`PR #${EVENT_PR_NUMBER} labeled with non-blocking label; keeping claim.`)
    }
    return
  }

  if (EVENT_ACTION === 'unlabeled' && labelNames.includes(READY_LABEL)) {
    log(`PR #${EVENT_PR_NUMBER} still carries "${READY_LABEL}" after unlabeled event; keeping claim.`)
    return
  }

  // unlabeled (ready label removed) or other release event
  log(`Clearing in-flight claim for PR #${EVENT_PR_NUMBER} (event: ${EVENT_ACTION || 'unknown'}).`)
  disableAutoMerge(EVENT_PR_NUMBER)
  removeLabel(EVENT_PR_NUMBER, PROCESSING_LABEL)
  await dequeue(0, String(EVENT_PR_NUMBER))
}

async function watchdog(): Promise<void> {
  const { inFlight } = await planAndFindLanding()
  if (!inFlight) {
    log('Queue is idle. Trying a dequeue in case ready PRs are still waiting.')
    await dequeue()
    return
  }

  const result = await maintainInFlight(inFlight.number)
  if (result.outcome !== 'waiting' || !result.snap) {
    log(`Watchdog finished after maintainInFlight (outcome=${result.outcome}) for PR #${inFlight.number}.`)
    return
  }

  const claimedAt = getClaimedAt(inFlight.number, result.rollup?.committedDate ?? null, result.snap.createdAt)
  const elapsedMinutes = (Date.now() - Date.parse(claimedAt)) / 60000

  if (Number.isFinite(elapsedMinutes) && elapsedMinutes <= STALE_AFTER_MINUTES) {
    log(
      `PR #${inFlight.number} has been in flight for ${Math.max(0, Math.round(elapsedMinutes))}m (since ${claimedAt}), under the ${STALE_AFTER_MINUTES}m threshold.`,
    )
    return
  }

  const pending = (result.rollup?.checks || []).filter((c) => c.bucket === 'pending')
  if (pending.length > 0) {
    const names = pending.map((c) => c.name).join(', ')
    log(
      `PR #${inFlight.number} still has pending check(s) after ${Math.round(elapsedMinutes)}m: ${names}. Soft-requeueing so another ready PR can proceed.`,
    )
    await softRequeueToBack(
      inFlight.number,
      `Soft-requeued by the merge-queue watchdog: still running check(s) after ${Math.round(elapsedMinutes)} minutes (${names}). Left in the queue (still has \`${READY_LABEL}\`) and skipped for this pass so other ready PRs can proceed.`,
    )
    return
  }

  await evict(
    inFlight.number,
    `Stuck in the merge queue for over ${STALE_AFTER_MINUTES} minutes with no resolution (mergeStateStatus=${result.snap.mergeStateStatus}, reviewDecision=${result.snap.reviewDecision || 'none'}). Confirm branch protection, required checks, or mergeability, then re-add \`${READY_LABEL}\`.`,
    'stale',
    result.snap.headRefOid,
    0,
    true,
  )
}

function warnIfDefaultTokenLive(): void {
  const token = process.env.GH_TOKEN || ''
  const defaultToken = process.env.MQ_GITHUB_TOKEN || ''
  if (!DRY_RUN && token && defaultToken && token === defaultToken) {
    log(
      'WARNING: Running live with default GITHUB_TOKEN (GH_TOKEN === MQ_GITHUB_TOKEN). Pushes and auto-merges performed with GITHUB_TOKEN do not automatically trigger GitHub Actions workflows. Configure a GitHub App (merge_queue_app_id + merge_queue_app_private_key) or PAT (merge_queue_token).',
    )
  }
}

const commands: Record<string, () => Promise<void>> = {
  dequeue,
  'check-completion': checkCompletion,
  cleanup,
  watchdog,
}
const run = commands[COMMAND]
if (!run) {
  throw new Error(`Unknown command: ${COMMAND}`)
}

warnIfDefaultTokenLive()
run().catch((err) => {
  console.error(sanitizeSecret(errorText(err)))
  process.exit(1)
})
