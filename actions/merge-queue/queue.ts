#!/usr/bin/env node
// Zero-dependency Node 22+ TypeScript merge-queue state machine.
// Commands: dequeue | check-completion | cleanup | watchdog (see action.yml).
//
// Stateless by design: all coordination truth lives in GitHub itself:
//   - In-flight PR: open PR targeting target_branch carrying processing_label
//   - Watched SHA: live PR headRefOid
//   - Claimed/synced clock: max(latest processing_label timeline event, head commit committedDate, latest keepalive comment for preparing PRs)
//   - Cancelled-check rerun budget: authoritative run_attempt from Actions Runs API
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

interface PrCommentNode {
  body?: string | null
  createdAt?: string | null
}

interface PrCommentsGraphQLResponse {
  errors?: Array<{ message?: string }>
  data?: {
    repository?: {
      pullRequest?: {
        comments?: {
          nodes?: Array<PrCommentNode | null>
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
  | 'stale-transaction'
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

function isExpressPr(labels: readonly string[]): boolean {
  if (PRIORITY_LABEL === '' || isPreparing(labels)) return false
  const target = PRIORITY_LABEL.toLowerCase()
  return labels.some((label) => label.toLowerCase() === target)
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
  'number,state,baseRefName,headRefName,headRefOid,headRepository,headRepositoryOwner,isCrossRepository,mergeable,mergeStateStatus,labels,autoMergeRequest,title,reviewDecision,isDraft,createdAt'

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

const KEEPALIVE_MARKER = '<!-- merge-queue:keepalive -->'

const PR_RECENT_COMMENTS_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      comments(last: 20) {
        nodes {
          body
          createdAt
        }
      }
    }
  }
}
`.trim()

function readRecentPrComments(prNumber: PrNumber): PrCommentNode[] {
  try {
    const resp = ghJson<PrCommentsGraphQLResponse>([
      'api',
      'graphql',
      '-f',
      `query=${PR_RECENT_COMMENTS_QUERY}`,
      '-F',
      `owner=${OWNER}`,
      '-F',
      `name=${REPO_NAME}`,
      '-F',
      `number=${Number(prNumber)}`,
    ])
    if (resp.errors && resp.errors.length > 0) {
      log(
        `Warning: could not read recent comments for PR #${prNumber}: ${resp.errors.map((e) => e.message || 'GraphQL error').join('; ')}`,
      )
      return []
    }
    const nodes = resp.data?.repository?.pullRequest?.comments?.nodes || []
    return nodes.filter((node): node is PrCommentNode => Boolean(node))
  } catch (err) {
    log(`Warning: could not read recent comments for PR #${prNumber}: ${errorText(err).split('\n')[0]}`)
    return []
  }
}

function prHasConflictComment(prNumber: PrNumber, headOid: string): boolean {
  const marker = `<!-- merge-queue:conflict head=${headOid} -->`
  return readRecentPrComments(prNumber).some((node) => Boolean(node.body?.includes(marker)))
}

function getLatestKeepaliveTimestamp(prNumber: PrNumber): string | null {
  const nodes = readRecentPrComments(prNumber)
  let latest: string | null = null
  for (const node of nodes) {
    if (!node.body?.includes(KEEPALIVE_MARKER) || !node.createdAt) continue
    if (!Number.isFinite(Date.parse(node.createdAt))) continue
    if (latest === null || compareIsoDates(node.createdAt, latest) >= 0) {
      latest = node.createdAt
    }
  }
  return latest
}

function commentPreparingConflict(
  prNumber: PrNumber,
  headOid: string,
  detail: string,
  headline?: string,
  footer?: string,
): void {
  const sha = headOid || 'unknown'
  const marker = `<!-- merge-queue:conflict head=${sha} -->`
  if (prHasConflictComment(prNumber, sha)) {
    log(`Conflict comment already posted for PR #${prNumber} at head ${sha.slice(0, 7)}; skipping duplicate comment.`)
    return
  }
  const intro =
    headline ??
    `Rebase onto \`${TARGET_BRANCH}\` conflicted while holding the merge-queue transaction lock (\`${PROCESSING_LABEL}\` + \`${READY_LABEL}\` + \`${PREPARING_LABEL}\`).`
  const outro =
    footer ??
    `Resolve the conflict locally and push to this branch while keeping the transaction lock (\`${PROCESSING_LABEL}\` + \`${READY_LABEL}\` + \`${PREPARING_LABEL}\`); remove \`${PREPARING_LABEL}\` once CI is green and ready to merge.`
  comment(prNumber, `${marker}\n${intro}\n\n${detail}\n\n${outro}`)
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

type QueueTier = 0 | 1 | 2

interface RankedCandidate extends PrSnapshot {
  tier: QueueTier
  readySince: string
}

function getCandidateTimelineInfo(
  prNumber: number,
  fallback: string,
): { readySince: string; latestProcessingAt: string | null } {
  const events = ghPaginatedJson(`repos/${REPO}/issues/${prNumber}/timeline?per_page=100`)
  let readySince: string | null = null
  let latestProcessingAt: string | null = null
  for (const e of events) {
    if (e.event !== 'labeled' || !e.created_at) continue
    if (e.label?.name === READY_LABEL) {
      if (readySince === null || compareIsoDates(e.created_at, readySince) >= 0) {
        readySince = e.created_at
      }
    } else if (e.label?.name === PROCESSING_LABEL) {
      if (latestProcessingAt === null || compareIsoDates(e.created_at, latestProcessingAt) >= 0) {
        latestProcessingAt = e.created_at
      }
    }
  }
  return {
    readySince: readySince || fallback,
    latestProcessingAt,
  }
}

function classifyCandidate(pr: PrSnapshot): RankedCandidate {
  const labelNames = labelNamesOf(pr.labels)
  const { readySince, latestProcessingAt } = getCandidateTimelineInfo(pr.number, pr.createdAt)
  let tier: QueueTier = 2
  if (isExpressPr(labelNames)) {
    tier = 0
  } else if (
    isPreparing(labelNames) &&
    latestProcessingAt !== null &&
    compareIsoDates(latestProcessingAt, readySince) >= 0
  ) {
    tier = 1
  }
  return { ...pr, tier, readySince }
}

function sortCandidates(items: readonly RankedCandidate[]): RankedCandidate[] {
  return [...items].sort(
    (a, b) => a.tier - b.tier || compareIsoDates(a.readySince, b.readySince) || a.number - b.number,
  )
}

function getClaimedAt(
  prNumber: PrNumber,
  committedDate: string | null,
  fallback: string,
  includeKeepalive = false,
): string {
  let labeledAt: string | null = null
  try {
    labeledAt = getLatestLabelTimestamp(prNumber, PROCESSING_LABEL)
  } catch (err) {
    log(
      `Warning: could not read timeline for PR #${prNumber}: ${errorText(err).split('\n')[0]}. Using commit date/createdAt.`,
    )
  }
  const keepaliveAt = includeKeepalive ? getLatestKeepaliveTimestamp(prNumber) : null
  const candidates = [labeledAt, committedDate, keepaliveAt].filter((v): v is string => Boolean(v))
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
 * Strongly-consistent discovery of the currently in-flight PR for TARGET_BRANCH.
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
      if (snap.state === 'OPEN' && snap.baseRefName === TARGET_BRANCH) {
        matching.push(snap)
      }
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
  const preparing = isPreparing(labelNamesOf(snap.labels))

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
  // Disarm auto-merge upfront whenever preparing (open transaction) or GitHub already flags BEHIND.
  if (snap.autoMergeRequest && (preparing || snap.mergeStateStatus === 'BEHIND')) {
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
    if (preparing) {
      log(
        `[dry-run] PR #${prNumber} carries "${PREPARING_LABEL}"; would hold transaction lock without merging or arming auto-merge.`,
      )
      return 'acted'
    }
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
      if (preparing) {
        if (snap.mergeable === 'CONFLICTING' || snap.mergeStateStatus === 'DIRTY') {
          log(
            `PR #${prNumber} carries "${PREPARING_LABEL}" and \`${TARGET_BRANCH}\` is already an ancestor of ${oldHead.slice(0, 7)}; treating GitHub mergeable=${snap.mergeable}/mergeStateStatus=${snap.mergeStateStatus} as stale cache. Holding transaction lock (${PROCESSING_LABEL}) without stamping a conflict.`,
          )
        } else {
          log(
            `PR #${prNumber} carries "${PREPARING_LABEL}" and is already up to date with ${TARGET_BRANCH}. Holding transaction lock without merging.`,
          )
        }
        return 'waiting'
      }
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
      if (preparing) {
        log(
          `Rebase onto \`${TARGET_BRANCH}\` conflicted for preparing PR #${prNumber} (${oldHead.slice(0, 7)}). Keeping transaction lock (${PROCESSING_LABEL}) for in-place conflict resolution.`,
        )
        commentPreparingConflict(prNumber, oldHead, detail)
        return 'waiting'
      }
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
        if (preparing) {
          log(
            `Refusing to push preparing PR #${prNumber} (${oldHead.slice(0, 7)}): rebase changed zero-context patch-id (${oldIds.patchId} -> ${newIds.patchId}, u0 ${oldIds.patchIdU0} -> ${newIds.patchIdU0}). Keeping transaction lock (${PROCESSING_LABEL}) for in-lock resync and evidence replay.`,
          )
          commentPreparingConflict(
            prNumber,
            oldHead,
            `- patch-id: \`${oldIds.patchId}\` -> \`${newIds.patchId}\`\n- patch-id (u0): \`${oldIds.patchIdU0}\` -> \`${newIds.patchIdU0}\``,
            `Rebase onto \`${TARGET_BRANCH}\` changed zero-context patch-id (\`u0\`) while holding the merge-queue transaction lock (\`${PROCESSING_LABEL}\` + \`${READY_LABEL}\` + \`${PREPARING_LABEL}\`), so the branch was NOT force-pushed.`,
            `Resync onto \`${TARGET_BRANCH}\` locally, push to this branch while keeping the transaction lock (\`${PROCESSING_LABEL}\` + \`${READY_LABEL}\` + \`${PREPARING_LABEL}\`), and replay/re-publish evidence before removing \`${PREPARING_LABEL}\`.`,
          )
          return 'waiting'
        }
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
        if (preparing) {
          log(
            `Force-with-lease push rejected for preparing PR #${prNumber} (branch moved concurrently). Keeping transaction lock (${PROCESSING_LABEL}) for next pass: ${pushErr.split('\n')[0]}`,
          )
          return 'waiting'
        }
        log(
          `Force-with-lease push rejected for PR #${prNumber} (branch moved concurrently). Releasing claim for next pass: ${pushErr.split('\n')[0]}`,
        )
        removeLabel(prNumber, PROCESSING_LABEL)
        return 'released'
      }
      throw new Error(`git push --force-with-lease failed for PR #${prNumber}: ${pushErr}`)
    }

    const nextStep = preparing
      ? 'holding transaction lock without merging'
      : REQUIRE_CHECKS
        ? 'arming auto-merge anyway'
        : 'attempting direct merge anyway'
    await waitForHeadOid(prNumber, newHead, nextStep)

    if (preparing) {
      log(
        `Rebased preparing PR #${prNumber} onto ${TARGET_BRANCH}: ${oldHead.slice(0, 7)} -> ${newHead.slice(0, 7)}. Holding transaction lock (${PREPARING_LABEL}); not merging.`,
      )
      return 'acted'
    }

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

// ---- express preemption of uncommitted preparing PRs ----

async function directMergeExpressPr(
  inFlight: PrSnapshot,
  expr: PrSnapshot,
  headRefOid: string,
  depth: number,
): Promise<'merged' | 'evicted' | 'skipped'> {
  logAction(
    `direct merge express PR #${expr.number} (--${MERGE_METHOD} --delete-branch --match-head-commit ${headRefOid}) while keeping preparing PR #${inFlight.number} locked`,
  )
  if (DRY_RUN) return 'merged'
  try {
    gh([
      'pr',
      'merge',
      String(expr.number),
      `--${MERGE_METHOD}`,
      '--delete-branch',
      '--match-head-commit',
      headRefOid,
    ])
  } catch (err) {
    const message = errorText(err)
    log(`Direct merge failed for express PR #${expr.number} (${headRefOid.slice(0, 7)}): ${message.split('\n')[0]}`)
    if (/403|forbidden|resource not accessible|permission|not authorized|must have write access/i.test(message)) {
      throw err
    }
    let isConflicting = /conflict|not mergeable|merge conflict/i.test(message)
    if (!isConflicting) {
      try {
        const current = ghJson<{ mergeable: string; mergeStateStatus: string }>([
          'pr',
          'view',
          String(expr.number),
          '--json',
          'mergeable,mergeStateStatus',
        ])
        if (current.mergeable === 'CONFLICTING' || current.mergeStateStatus === 'DIRTY') {
          isConflicting = true
        }
      } catch {
        // Unable to inspect mergeability; skip so next pass retries without hurting inFlight.
      }
    }
    if (isConflicting) {
      await evict(
        expr.number,
        `Direct merge onto \`${TARGET_BRANCH}\` failed because the PR is conflicting. Resolve the conflict manually, then re-add \`${READY_LABEL}\`.`,
        'conflict',
        headRefOid,
        depth,
        false,
      )
      return 'evicted'
    }
    log(`Leaving express PR #${expr.number} queued for retry without disturbing preparing PR #${inFlight.number}.`)
    return 'skipped'
  }
  log(
    `Directly merged express PR #${expr.number} (--${MERGE_METHOD}, head=${headRefOid.slice(0, 7)}) in place while keeping preparing PR #${inFlight.number} locked.`,
  )
  removeLabel(expr.number, READY_LABEL)
  if (labelNamesOf(expr.labels).includes(PROCESSING_LABEL)) {
    removeLabel(expr.number, PROCESSING_LABEL)
  }
  return 'merged'
}

async function yieldInFlightForExpressPr(
  inFlight: PrSnapshot,
  expr: PrSnapshot,
  headRefOid: string,
  depth: number,
  existingRollup: CommitRollup | null,
  autoMergeDisarmed: boolean,
): Promise<'async_yielded' | 'skipped'> {
  if (inFlight.autoMergeRequest && !disableAutoMerge(inFlight.number)) {
    log(
      `Could not disable auto-merge on preparing PR #${inFlight.number} before async preemption for express PR #${expr.number}. Skipping for this pass.`,
    )
    return 'skipped'
  }
  inFlight.autoMergeRequest = null
  log(
    `Preempting preparing PR #${inFlight.number} (temporarily yielding "${PROCESSING_LABEL}", retaining "${PREPARING_LABEL}" + "${READY_LABEL}") for express PR #${expr.number} "${expr.title}".`,
  )
  removeLabel(inFlight.number, PROCESSING_LABEL)
  addLabel(expr.number, PROCESSING_LABEL)
  if (!expr.autoMergeRequest || autoMergeDisarmed) {
    const armRes = enableAutoMerge(expr.number, headRefOid, existingRollup)
    if (armRes === 'merged') {
      removeLabel(expr.number, PROCESSING_LABEL)
      removeLabel(expr.number, READY_LABEL)
      await dequeue(depth + 1, String(expr.number))
    }
  }
  return 'async_yielded'
}

async function syncExpressPreemptPr(
  inFlight: PrSnapshot,
  expr: PrSnapshot,
  depth: number,
): Promise<'merged' | 'evicted' | 'skipped' | 'async_yielded'> {
  if (DRY_RUN) {
    if (!REQUIRE_CHECKS) {
      logAction(
        `synchronously preempt preparing PR #${inFlight.number} to rebase and direct-merge express PR #${expr.number} (${expr.headRefName}) onto ${TARGET_BRANCH}`,
      )
      return 'merged'
    }
    logAction(
      `preempt preparing PR #${inFlight.number} for express PR #${expr.number} (${expr.headRefName}) onto ${TARGET_BRANCH}`,
    )
    return 'async_yielded'
  }

  let autoMergeDisarmed = false
  if (expr.autoMergeRequest && expr.mergeStateStatus === 'BEHIND') {
    if (!disableAutoMerge(expr.number)) {
      log(
        `Could not disable auto-merge on express PR #${expr.number} before rebasing. Skipping for this pass without disturbing preparing PR #${inFlight.number}.`,
      )
      return 'skipped'
    }
    autoMergeDisarmed = true
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'mq-express-'))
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
        `refs/heads/${expr.headRefName}:refs/remotes/origin/${expr.headRefName}`,
      ],
      { auth: true },
    )

    const targetRef = `refs/remotes/origin/${TARGET_BRANCH}`
    const headRef = `refs/remotes/origin/${expr.headRefName}`
    const oldHead = git(tmpDir, ['rev-parse', headRef])

    if (isGitAncestor(tmpDir, targetRef, headRef)) {
      log(`Express PR #${expr.number} is already up to date with ${TARGET_BRANCH} (skipping rebase).`)
      const mergeable = await resolveMergeable(expr.number, expr.mergeable)
      if (mergeable === 'CONFLICTING') {
        await evict(
          expr.number,
          `PR #${expr.number} is reported CONFLICTING against \`${TARGET_BRANCH}\` by GitHub. Resolve the conflict manually, then re-add \`${READY_LABEL}\`.`,
          'conflict',
          oldHead,
          depth,
          false,
        )
        return 'evicted'
      }

      if (!REQUIRE_CHECKS) {
        return await directMergeExpressPr(inFlight, expr, oldHead, depth)
      }

      let rollup: CommitRollup | null = null
      try {
        rollup = readCommitRollup(oldHead)
      } catch (err) {
        log(
          `Could not read status checks for express PR #${expr.number} (${oldHead.slice(0, 7)}): ${errorText(err).split('\n')[0]}. Falling back to async preemption handoff.`,
        )
      }

      if (rollup) {
        const failing = rollup.checks.filter((c) => c.bucket === 'fail')
        const cancelled = rollup.checks.filter((c) => c.bucket === 'cancelled')
        const pending = rollup.checks.filter((c) => c.bucket === 'pending')
        if (failing.length > 0) {
          const names = failing.map((c) => c.name).join(', ')
          await evict(
            expr.number,
            `Check(s) failed on express PR #${expr.number}: ${names}. Fix the failing check(s), then re-add \`${READY_LABEL}\`.`,
            'checks_failed',
            oldHead,
            depth,
            false,
          )
          return 'evicted'
        }
        if (cancelled.length === 0 && pending.length === 0 && rollup.checks.length > 0) {
          log(
            `Express PR #${expr.number} is already up to date with ${TARGET_BRANCH} and has ${rollup.checks.length} passing check(s); synchronously preempting preparing PR #${inFlight.number} without releasing its lock.`,
          )
          return await directMergeExpressPr(inFlight, expr, oldHead, depth)
        }
      }

      return await yieldInFlightForExpressPr(inFlight, expr, oldHead, depth, rollup, autoMergeDisarmed)
    }

    if (expr.autoMergeRequest && !autoMergeDisarmed) {
      if (!disableAutoMerge(expr.number)) {
        log(
          `Could not disable auto-merge on express PR #${expr.number} before rebasing. Skipping for this pass without disturbing preparing PR #${inFlight.number}.`,
        )
        return 'skipped'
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
        expr.number,
        `Rebase onto \`${TARGET_BRANCH}\` conflicted.\n\n${detail}\n\nResolve the conflict locally, force-push your branch, and re-add \`${READY_LABEL}\`.`,
        'conflict',
        oldHead,
        depth,
        false,
      )
      return 'evicted'
    }

    const newHead = git(tmpDir, ['rev-parse', 'HEAD'])

    if (VERIFY_PATCH_ID && oldIds) {
      const newIds = patchIdsOfRange(tmpDir, targetRef, 'HEAD')
      if (oldIds.patchId !== newIds.patchId && oldIds.patchIdU0 !== newIds.patchIdU0) {
        log(
          `Refusing to push express PR #${expr.number}: rebase changed zero-context patch-id (${oldIds.patchId} -> ${newIds.patchId}, u0 ${oldIds.patchIdU0} -> ${newIds.patchIdU0}).`,
        )
        await evict(
          expr.number,
          `Rebase onto \`${TARGET_BRANCH}\` changed zero-context patch-id; re-verify/re-capture evidence on updated branch before re-queueing.\n\n- patch-id: \`${oldIds.patchId}\` -> \`${newIds.patchId}\`\n- patch-id (u0): \`${oldIds.patchIdU0}\` -> \`${newIds.patchIdU0}\``,
          'patch_changed',
          oldHead,
          depth,
          false,
        )
        return 'evicted'
      }
    }

    if (REQUIRE_CHECKS && inFlight.autoMergeRequest) {
      if (!disableAutoMerge(inFlight.number)) {
        log(
          `Could not disable auto-merge on preparing PR #${inFlight.number} before async preemption for express PR #${expr.number}. Skipping for this pass.`,
        )
        return 'skipped'
      }
      inFlight.autoMergeRequest = null
    }

    const pushRes = tryGit(
      tmpDir,
      [
        'push',
        `--force-with-lease=refs/heads/${expr.headRefName}:${oldHead}`,
        'origin',
        `HEAD:refs/heads/${expr.headRefName}`,
      ],
      { auth: true },
    )
    if (!pushRes.ok) {
      const pushErr = sanitizeSecret(pushRes.stderr || pushRes.stdout)
      if (/stale info|rejected|non-fast-forward|fetch first/i.test(pushErr)) {
        log(
          `Force-with-lease push rejected for express PR #${expr.number} (branch moved concurrently). Skipping for this pass without disturbing preparing PR #${inFlight.number}: ${pushErr.split('\n')[0]}`,
        )
        return 'skipped'
      }
      throw new Error(`git push --force-with-lease failed for express PR #${expr.number}: ${pushErr}`)
    }

    await waitForHeadOid(
      expr.number,
      newHead,
      REQUIRE_CHECKS ? 'arming auto-merge anyway' : 'attempting direct merge anyway',
    )

    if (!REQUIRE_CHECKS) {
      log(
        `Rebased express PR #${expr.number} onto ${TARGET_BRANCH}: ${oldHead.slice(0, 7)} -> ${newHead.slice(0, 7)}. Synchronously preempting preparing PR #${inFlight.number}.`,
      )
      return await directMergeExpressPr(inFlight, expr, newHead, depth)
    }

    log(
      `Rebased express PR #${expr.number} onto ${TARGET_BRANCH}: ${oldHead.slice(0, 7)} -> ${newHead.slice(0, 7)}. Yielding preparing PR #${inFlight.number} for async checks.`,
    )
    return await yieldInFlightForExpressPr(inFlight, expr, newHead, depth, null, true)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function tryPreemptPreparingInFlight(
  inFlight: PrSnapshot,
  depth: number,
  excludePr: string,
): Promise<'none' | 'sync_merged' | 'async_yielded'> {
  if (PRIORITY_LABEL === '') return 'none'
  const inFlightLabels = labelNamesOf(inFlight.labels)
  if (
    !isPreparing(inFlightLabels) ||
    !inFlightLabels.includes(READY_LABEL) ||
    findBlockLabel(inFlight.labels, BLOCK_LABELS) ||
    inFlight.isDraft ||
    (REQUIRE_REVIEW &&
      (inFlight.reviewDecision === 'CHANGES_REQUESTED' || inFlight.reviewDecision === 'REVIEW_REQUIRED'))
  ) {
    return 'none'
  }

  const prs = ghJson<PrSnapshot[]>([
    'pr',
    'list',
    '--state',
    'open',
    '--base',
    TARGET_BRANCH,
    '--label',
    READY_LABEL,
    '--limit',
    '100',
    '--json',
    PR_VIEW_FIELDS,
  ])

  const expressCandidates = prs.filter(
    (pr) =>
      pr.number !== inFlight.number &&
      String(pr.number) !== String(excludePr) &&
      isExpressPr(labelNamesOf(pr.labels)),
  )
  if (expressCandidates.length === 0) return 'none'

  const ranked = sortCandidates(
    expressCandidates.map((pr) => ({
      ...pr,
      tier: 0 as const,
      readySince: getCandidateTimelineInfo(pr.number, pr.createdAt).readySince,
    })),
  )

  for (const item of ranked) {
    if (item.autoMergeRequest && findBlockLabel(item.labels, BLOCK_LABELS)) {
      disableAutoMerge(item.number)
    }
  }

  let mergedCount = 0
  for (const next of ranked) {
    const blockLabel = findBlockLabel(next.labels, BLOCK_LABELS)
    if (blockLabel) {
      log(
        `Skipping express PR #${next.number} "${next.title}": labeled \`${blockLabel}\`. It stays queued and becomes eligible once removed.`,
      )
      continue
    }
    if (next.isDraft) {
      log(
        `Skipping express PR #${next.number} "${next.title}": still a draft. It stays queued and becomes eligible when marked ready for review.`,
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
          `Skipping express PR #${next.number} "${next.title}": reviewDecision=REVIEW_REQUIRED. It stays queued and becomes eligible once approved.`,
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

    const outcome = await syncExpressPreemptPr(inFlight, next, depth)
    if (outcome === 'async_yielded') return 'async_yielded'
    if (outcome === 'merged') mergedCount++
  }

  return mergedCount > 0 ? 'sync_merged' : 'none'
}

// ---- in-flight maintenance ----

async function maintainInFlight(
  prNumber: PrNumber,
  depth = 0,
  forceGitAncestryCheck = false,
): Promise<MaintainResult> {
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

  const preparing = isPreparing(labelNames)
  if (preparing && updatedSnap.autoMergeRequest) {
    disableAutoMerge(prNumber)
    updatedSnap.autoMergeRequest = null
  }

  const isConflictingOrDirty = mergeable === 'CONFLICTING' || status.mergeStateStatus === 'DIRTY'

  // Check authoritative git ancestry BEFORE trusting GitHub's CONFLICTING/DIRTY cache:
  // if origin/<target> is already an ancestor of head, GitHub's CONFLICTING/DIRTY is stale cache
  // and must never stamp a false conflict marker or evict.
  if (
    status.mergeStateStatus === 'BEHIND' ||
    COMMAND === 'dequeue' ||
    forceGitAncestryCheck ||
    (preparing && isConflictingOrDirty)
  ) {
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
    if (preparing) {
      return { outcome: 'waiting', snap: updatedSnap, rollup: null }
    }
    if (isConflictingOrDirty) {
      log(
        `In-flight PR #${prNumber} is already up to date with \`${TARGET_BRANCH}\` in git, but GitHub still reports ${mergeable}/${status.mergeStateStatus}. Waiting for GitHub mergeability cache to converge.`,
      )
      return { outcome: 'waiting', snap: updatedSnap, rollup: null }
    }
  }

  if (preparing) {
    log(
      `In-flight PR #${prNumber} carries "${PREPARING_LABEL}" (head=${updatedSnap.headRefOid.slice(0, 7)}). Holding transaction lock without evaluating CI or merging.`,
    )
    return { outcome: 'waiting', snap: updatedSnap, rollup: null }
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

  const inFlight = findInFlightPr()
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
    if (isPreparing(labelNamesOf(inFlight.labels)) && PRIORITY_LABEL !== '') {
      const preemptOutcome = await tryPreemptPreparingInFlight(inFlight, depth, excludePr)
      if (preemptOutcome === 'async_yielded') return
      if (preemptOutcome === 'sync_merged') {
        log(
          `Synchronously merged Tier-0 express PR(s) while keeping preparing PR #${inFlight.number} locked; immediately maintaining PR #${inFlight.number} onto latest ${TARGET_BRANCH}.`,
        )
        await maintainInFlight(inFlight.number, depth + 1, true)
        return
      }
    }
    log(`Already in flight: PR #${inFlight.number}. Re-evaluating instead of no-op'ing.`)
    await maintainInFlight(inFlight.number, depth)
    return
  }

  const prs = ghJson<PrSnapshot[]>([
    'pr',
    'list',
    '--state',
    'open',
    '--base',
    TARGET_BRANCH,
    '--label',
    READY_LABEL,
    '--limit',
    '100',
    '--json',
    PR_VIEW_FIELDS,
  ])

  const candidates = prs.filter((pr) => String(pr.number) !== String(excludePr))
  if (candidates.length === 0) {
    log(
      prs.length > 0
        ? `Queue is empty apart from just-released PR #${excludePr} (excluded this pass; search index lags label changes).`
        : 'Queue is empty.',
    )
    return
  }

  // Deterministic 3-tier priority ordering:
  //   Tier 0: Express priority PRs (PRIORITY_LABEL without PREPARING_LABEL)
  //   Tier 1: Preempted preparing transactions (PREPARING_LABEL with prior PROCESSING_LABEL >= readySince)
  //   Tier 2: Standard ready PRs
  // Within each tier: earliest ready_label timestamp, tie-break by PR number ascending.
  const withMeta = sortCandidates(candidates.map((pr) => classifyCandidate(pr)))

  if (depth === 0) {
    log(`FIFO queue order: ${withMeta.map((item) => `#${item.number}`).join(', ')}`)
  }

  // Disarm auto-merge on every blocked candidate immediately.
  for (const item of withMeta) {
    if (item.autoMergeRequest && findBlockLabel(item.labels, BLOCK_LABELS)) {
      disableAutoMerge(item.number)
    }
  }

  for (const next of withMeta) {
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

    log(`Dequeuing PR #${next.number} "${next.title}" (ready since ${next.readySince})`)
    addLabel(next.number, PROCESSING_LABEL)
    await syncBranchAndWatch(next.number, next, depth)
    return
  }

  log(
    `No eligible PRs: every ready-labeled PR targeting ${TARGET_BRANCH} is blocked, a draft, or awaiting review. Queue stays idle.`,
  )
}

async function checkCompletion(): Promise<void> {
  const inFlight = findInFlightPr()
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
    if (isPreparing(labelNames)) {
      log(
        `Synchronize on preparing PR #${EVENT_PR_NUMBER} (head=${snap.headRefOid.slice(0, 7)}); keeping transaction lock (${PROCESSING_LABEL}).`,
      )
      return
    }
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
  const inFlight = findInFlightPr()
  if (!inFlight) {
    log('Queue is idle. Trying a dequeue in case ready PRs are still waiting.')
    await dequeue()
    return
  }

  let forceGitAncestryCheck = false
  if (isPreparing(labelNamesOf(inFlight.labels)) && PRIORITY_LABEL !== '') {
    const preemptOutcome = await tryPreemptPreparingInFlight(inFlight, 0, '')
    if (preemptOutcome === 'async_yielded') return
    if (preemptOutcome === 'sync_merged') {
      forceGitAncestryCheck = true
    }
  }

  const result = await maintainInFlight(inFlight.number, 0, forceGitAncestryCheck)
  if (result.outcome !== 'waiting' || !result.snap) {
    log(`Watchdog finished after maintainInFlight (outcome=${result.outcome}) for PR #${inFlight.number}.`)
    return
  }

  const preparing = isPreparing(labelNamesOf(result.snap.labels))
  let committedDate = result.rollup?.committedDate ?? null
  if (preparing && !committedDate) {
    try {
      committedDate = readCommitRollup(result.snap.headRefOid).committedDate
    } catch (err) {
      log(
        `Warning: could not read head commit date for PR #${inFlight.number} (${result.snap.headRefOid.slice(0, 7)}): ${errorText(err).split('\n')[0]}. Using processing_label/createdAt.`,
      )
    }
  }

  const claimedAt = getClaimedAt(inFlight.number, committedDate, result.snap.createdAt, preparing)
  const elapsedMinutes = (Date.now() - Date.parse(claimedAt)) / 60000

  if (preparing) {
    if (Number.isFinite(elapsedMinutes) && elapsedMinutes < STALE_AFTER_MINUTES) {
      log(
        `Preparing PR #${inFlight.number} has been active for ${Math.max(0, Math.round(elapsedMinutes))}m (since ${claimedAt}), under the ${STALE_AFTER_MINUTES}m transaction lease timeout.`,
      )
      return
    }
    await evict(
      inFlight.number,
      `Transaction lease timed out after ${Math.max(0, Math.round(elapsedMinutes))} minutes without activity (limit ${STALE_AFTER_MINUTES}m, last activity ${claimedAt}) while holding \`${PREPARING_LABEL}\`. Re-add \`${READY_LABEL}\` when ready to start a new transaction.`,
      'stale-transaction',
      result.snap.headRefOid,
      0,
      true,
    )
    return
  }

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
