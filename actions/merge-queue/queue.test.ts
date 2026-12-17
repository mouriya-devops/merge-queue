import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { FakePr, FakeScenario } from './fake-gh.ts'

const root = dirname(fileURLToPath(import.meta.url))
const REPO = 'mouriya-devops/example'
const READY = 'merge-queue: ready'
const PROCESSING = 'merge-queue: processing'
const PREPARING = 'merge-queue: preparing'
const PRIORITY = 'bug'
const ACTION_REQUIRED = 'merge-queue: action-required'

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

interface GitFixture {
  dir: string
  bareDir: string
  workDir: string
  cleanup: () => void
  headOf: (branch: string) => string
}

function createGitFixture(): GitFixture {
  const dir = mkdtempSync(join(tmpdir(), 'mq-git-fixture-'))
  const bareDir = join(dir, 'origin.git')
  const workDir = join(dir, 'work')
  execFileSync('git', ['init', '--bare', '--quiet', bareDir])
  execFileSync('git', ['init', '-b', 'main', '--quiet', workDir])
  git(workDir, ['remote', 'add', 'origin', bareDir])
  git(workDir, ['config', 'user.name', 'Fixture'])
  git(workDir, ['config', 'user.email', 'fixture@example.com'])
  writeFileSync(join(workDir, 'base.txt'), 'L1\nL2\nL3\nL4\nL5\nL6\nL7\n')
  writeFileSync(join(workDir, 'other.txt'), 'other-1\n')
  git(workDir, ['add', '.'])
  git(workDir, ['commit', '-m', 'init main', '--quiet'])
  git(workDir, ['push', '-u', 'origin', 'main', '--quiet'])
  return {
    dir,
    bareDir,
    workDir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    headOf: (branch: string) => git(bareDir, ['rev-parse', `refs/heads/${branch}`]),
  }
}

function pr(number: number, overrides: Partial<FakePr> = {}): FakePr {
  return {
    number,
    title: `PR ${number}`,
    labels: [{ name: READY }],
    createdAt: `2026-01-0${Math.min(number, 9)}T00:00:00Z`,
    isDraft: false,
    reviewDecision: 'APPROVED',
    state: 'OPEN',
    baseRefName: 'main',
    headRefName: `feat-${number}`,
    headRefOid: `000000000000000000000000000000000000000${number}`.slice(-40),
    headRepository: { name: 'example' },
    headRepositoryOwner: { login: 'mouriya-devops' },
    isCrossRepository: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    autoMergeRequest: null,
    committedDate: '2026-01-05T00:00:00Z',
    timeline: [{ event: 'labeled', label: { name: READY }, created_at: `2026-01-0${Math.min(number, 9)}T01:00:00Z` }],
    rollupNodes: [
      {
        __typename: 'CheckRun',
        name: 'test',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        detailsUrl: 'https://github.com/mouriya-devops/example/actions/runs/900/job/1',
      },
    ],
    workflowRuns: [{ id: 900, status: 'completed', conclusion: 'success', run_attempt: 1 }],
    ...overrides,
  }
}

function run(command: string, scenario: FakeScenario, env: Record<string, string | null | undefined> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mq-run-'))
  try {
    const scenarioPath = join(dir, 'scenario.json')
    const logPath = join(dir, 'calls.json')
    const ghPath = join(dir, 'gh')
    writeFileSync(scenarioPath, JSON.stringify(scenario))
    writeFileSync(logPath, '[]')
    writeFileSync(
      ghPath,
      `#!/bin/sh\nexec ${process.execPath} ${JSON.stringify(join(root, 'fake-gh.ts'))} "$@"\n`,
    )
    chmodSync(ghPath, 0o755)
    const childEnv: Record<string, string | undefined> = {
      ...process.env,
      PATH: `${dir}:${process.env.PATH || '/usr/bin:/bin'}`,
      GITHUB_REPOSITORY: REPO,
      GH_TOKEN: 'app-install-token',
      MQ_GITHUB_TOKEN: 'default-gha-token',
      MQ_TARGET_BRANCH: 'main',
      MQ_COMMAND: command,
      MQ_UPDATE_BRANCH_POLL_ATTEMPTS: '2',
      MQ_UPDATE_BRANCH_POLL_INTERVAL_MS: '0',
      MQ_MERGEABLE_POLL_ATTEMPTS: '2',
      MQ_MERGEABLE_POLL_INTERVAL_MS: '0',
      GH_SCENARIO: scenarioPath,
      GH_CALL_LOG: logPath,
    }
    if (scenario.gitBareRepo) {
      childEnv.MQ_GIT_REMOTE_URL = scenario.gitBareRepo
    }
    for (const [key, value] of Object.entries(env)) {
      if (value == null) delete childEnv[key]
      else childEnv[key] = value
    }
    const result = spawnSync(process.execPath, [join(root, 'queue.ts')], {
      encoding: 'utf8',
      env: childEnv,
    })
    return {
      status: result.status,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      scenario: JSON.parse(readFileSync(scenarioPath, 'utf8')) as FakeScenario,
      calls: JSON.parse(readFileSync(logPath, 'utf8')) as string[][],
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function labelsOf(scenario: FakeScenario, prNumber: number): string[] {
  const item = (scenario.prs || []).find((p) => p.number === prNumber)
  return (item?.labels || []).map((l) => l.name)
}

function assertOk(res: ReturnType<typeof run>, pattern?: RegExp): void {
  assert.equal(res.status, 0, `exit ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  if (pattern) assert.match(res.stdout, pattern)
}

// ---- configuration & startup ----

test('config validation fails closed on missing/invalid env vars', () => {
  assert.notEqual(run('dequeue', { prs: [] }, { GITHUB_REPOSITORY: '' }).status, 0)
  assert.notEqual(run('dequeue', { prs: [] }, { GITHUB_REPOSITORY: 'badrepo' }).status, 0)
  assert.notEqual(run('dequeue', { prs: [] }, { MQ_TARGET_BRANCH: '' }).status, 0)
  assert.notEqual(run('dequeue', { prs: [] }, { MQ_MERGE_METHOD: 'fast-forward' }).status, 0)
  assert.notEqual(run('nope', { prs: [] }).status, 0)
})

test('warns loudly when running live with default GITHUB_TOKEN, suppressed in dry_run or with App/PAT token', () => {
  const liveSame = run('dequeue', { prs: [] }, { GH_TOKEN: 'same-tok', MQ_GITHUB_TOKEN: 'same-tok' })
  assertOk(liveSame, /WARNING: Running live with default GITHUB_TOKEN/)

  const drySame = run(
    'dequeue',
    { prs: [] },
    { GH_TOKEN: 'same-tok', MQ_GITHUB_TOKEN: 'same-tok', MQ_DRY_RUN: 'true' },
  )
  assertOk(drySame)
  assert.doesNotMatch(drySame.stdout, /WARNING: Running live with default GITHUB_TOKEN/)

  const liveDistinct = run('dequeue', { prs: [] }, { GH_TOKEN: 'app-tok', MQ_GITHUB_TOKEN: 'gha-tok' })
  assertOk(liveDistinct)
  assert.doesNotMatch(liveDistinct.stdout, /WARNING: Running live with default GITHUB_TOKEN/)
})

test('dequeue reports empty queue cleanly', () => {
  assertOk(run('dequeue', { prs: [] }), /Queue is empty/)
})

// ---- real git rebase + patch-id / u0 + force-with-lease ----

test('real git: clean rebase disarms auto-merge first, pushes force-with-lease, polls SHA, and re-arms auto-merge', () => {
  const fix = createGitFixture()
  try {
    // PR branch adds a new file from initial main
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'feat.txt'), 'hello feat\n')
    git(fix.workDir, ['add', 'feat.txt'])
    git(fix.workDir, ['commit', '-m', 'add feat', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead = fix.headOf('feat-1')

    // main advances on unrelated file
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-2\n')
    git(fix.workDir, ['commit', '-am', 'advance main', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])
    const mainHead = fix.headOf('main')

    const res = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: oldHead,
          autoMergeRequest: { enabledBy: 'human' },
        }),
      ],
    })
    assertOk(res, /Rebased PR #1 onto main/)

    const newHead = fix.headOf('feat-1')
    assert.notEqual(newHead, oldHead)
    // Verify newHead's parent is mainHead (true linear rebase, not merge commit!)
    const parents = git(fix.bareDir, ['rev-list', '--parents', '-n', '1', newHead]).split(' ').slice(1)
    assert.deepEqual(parents, [mainHead])

    assert.ok(labelsOf(res.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(res.scenario, 1).includes(READY))
    assert.deepEqual(res.scenario.mergeOps, [
      { pr: 1, args: ['1', '--disable-auto'] },
      { pr: 1, args: ['1', '--auto', '--squash'] },
    ])
  } finally {
    fix.cleanup()
  }
})

test('real git: nearby context shift changes full patchId but conserves u0 -> rebase push succeeds', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'base.txt'), 'L1\nL2\nL3\nL4\nL5-feat\nL6\nL7\n')
    git(fix.workDir, ['commit', '-am', 'feat edits L5', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])
    const oldHead = fix.headOf('feat-2')

    // main edits L3 (within 3-line context of L5, clean 3-way rebase)
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'base.txt'), 'L1\nL2\nL3-main\nL4\nL5\nL6\nL7\n')
    git(fix.workDir, ['commit', '-am', 'main edits L3', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])

    const res = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [pr(2, { headRefName: 'feat-2', headRefOid: oldHead })],
    })
    assertOk(res, /Rebased PR #2 onto main/)
    assert.notEqual(fix.headOf('feat-2'), oldHead)
    assert.ok(labelsOf(res.scenario, 2).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('real git: u0 divergence with verify_patch_id=true refuses push, evicts with diagnostic, and dequeues next PR', () => {
  const fix = createGitFixture()
  try {
    // PR 1 changes two files in two commits; main absorbs one of them -> u0 diverges on rebase
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-shared\n')
    git(fix.workDir, ['commit', '-am', 'shared change', '--quiet'])
    writeFileSync(join(fix.workDir, 'unique.txt'), 'unique\n')
    git(fix.workDir, ['add', 'unique.txt'])
    git(fix.workDir, ['commit', '-m', 'unique change', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead1 = fix.headOf('feat-1')

    // main lands the exact same change to other.txt
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-shared\n')
    git(fix.workDir, ['commit', '-am', 'main lands shared change', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])

    // PR 2 is already based on latest main -> should be claimed after PR 1 is evicted
    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'pr2.txt'), 'pr2\n')
    git(fix.workDir, ['add', 'pr2.txt'])
    git(fix.workDir, ['commit', '-m', 'pr2', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])
    const head2 = fix.headOf('feat-2')

    const res = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, { headRefName: 'feat-1', headRefOid: oldHead1 }),
        pr(2, { headRefName: 'feat-2', headRefOid: head2 }),
      ],
    })
    assertOk(res, /changed zero-context patch-id/)
    // PR 1 MUST NOT have been pushed!
    assert.equal(fix.headOf('feat-1'), oldHead1)
    assert.deepEqual(labelsOf(res.scenario, 1), [ACTION_REQUIRED])
    assert.match(
      res.scenario.comments?.[0]?.body || '',
      new RegExp(`^<!-- merge-queue:evicted head=${oldHead1} reason=patch_changed -->`),
    )
    assert.match(res.scenario.comments?.[0]?.body || '', /patch-id: `[0-9a-f]{40}` -> `[0-9a-f]{40}`/)
    assert.match(res.scenario.comments?.[0]?.body || '', /patch-id \(u0\): `[0-9a-f]{40}` -> `[0-9a-f]{40}`/)
    // Chained dequeue claimed PR 2!
    assert.ok(labelsOf(res.scenario, 2).includes(PROCESSING))
    assert.ok(res.scenario.mergeOps?.some((op) => op.pr === 2 && op.args.includes('--auto')))
  } finally {
    fix.cleanup()
  }
})

test('real git: u0 divergence with verify_patch_id=false allows push', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-shared\n')
    git(fix.workDir, ['commit', '-am', 'shared change', '--quiet'])
    writeFileSync(join(fix.workDir, 'unique.txt'), 'unique\n')
    git(fix.workDir, ['add', 'unique.txt'])
    git(fix.workDir, ['commit', '-m', 'unique change', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead1 = fix.headOf('feat-1')

    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-shared\n')
    git(fix.workDir, ['commit', '-am', 'main lands shared change', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])

    const res = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [pr(1, { headRefName: 'feat-1', headRefOid: oldHead1 })],
      },
      { MQ_VERIFY_PATCH_ID: 'false' },
    )
    assertOk(res, /Rebased PR #1 onto main/)
    assert.notEqual(fix.headOf('feat-1'), oldHead1)
  } finally {
    fix.cleanup()
  }
})

test('real git: rebase conflict aborts, does not push, evicts with conflicting files, and dequeues next PR', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'feat-conflict\n')
    git(fix.workDir, ['commit', '-am', 'feat edit', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead1 = fix.headOf('feat-1')

    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'main-conflict\n')
    git(fix.workDir, ['commit', '-am', 'main edit', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])

    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'clean.txt'), 'ok\n')
    git(fix.workDir, ['add', 'clean.txt'])
    git(fix.workDir, ['commit', '-m', 'clean', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])
    const head2 = fix.headOf('feat-2')

    const res = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, { headRefName: 'feat-1', headRefOid: oldHead1 }),
        pr(2, { headRefName: 'feat-2', headRefOid: head2 }),
      ],
    })
    assertOk(res, /Rebase onto `main` conflicted/)
    assert.equal(fix.headOf('feat-1'), oldHead1)
    assert.deepEqual(labelsOf(res.scenario, 1), [ACTION_REQUIRED])
    assert.match(
      res.scenario.comments?.[0]?.body || '',
      new RegExp(`^<!-- merge-queue:evicted head=${oldHead1} reason=conflict -->`),
    )
    assert.match(res.scenario.comments?.[0]?.body || '', /`other\.txt`/)
    assert.ok(labelsOf(res.scenario, 2).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('real git: already up-to-date skips rebase, polls resolveMergeable out of UNKNOWN, and arms auto-merge (or evicts CONFLICTING)', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'f1.txt'), '1\n')
    git(fix.workDir, ['add', 'f1.txt'])
    git(fix.workDir, ['commit', '-m', 'f1', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const head1 = fix.headOf('feat-1')

    const okRes = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: head1,
          mergeable: 'UNKNOWN',
          mergeableSequence: ['UNKNOWN', 'MERGEABLE'],
        }),
      ],
    })
    assertOk(okRes, /already up to date with main/)
    assert.equal(fix.headOf('feat-1'), head1)
    assert.ok(okRes.scenario.mergeOps?.some((op) => op.pr === 1 && op.args.includes('--auto')))

    const conflictRes = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: head1,
          mergeable: 'UNKNOWN',
          mergeableSequence: ['CONFLICTING'],
        }),
      ],
    })
    assertOk(conflictRes, /reported CONFLICTING/)
    assert.deepEqual(labelsOf(conflictRes.scenario, 1), [ACTION_REQUIRED])
  } finally {
    fix.cleanup()
  }
})

test('real git: force-with-lease rejection releases claim without evicting', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'f1.txt'), '1\n')
    git(fix.workDir, ['add', 'f1.txt'])
    git(fix.workDir, ['commit', '-m', 'f1', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead = fix.headOf('feat-1')

    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-2\n')
    git(fix.workDir, ['commit', '-am', 'main advance', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])

    // Install pre-receive hook simulating concurrent branch update ("stale info")
    const hookPath = join(fix.bareDir, 'hooks', 'pre-receive')
    writeFileSync(hookPath, '#!/bin/sh\necho "stale info" >&2\nexit 1\n')
    chmodSync(hookPath, 0o755)

    const res = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [pr(1, { headRefName: 'feat-1', headRefOid: oldHead })],
    })
    assertOk(res, /Force-with-lease push rejected/)
    assert.deepEqual(labelsOf(res.scenario, 1), [READY])
    assert.equal(res.scenario.comments, undefined)
  } finally {
    fix.cleanup()
  }
})

// ---- FIFO ordering, fork PRs, review gate, block labels, drafts ----

test('FIFO orders strictly by latest ready_label timestamp, fallback createdAt, tie-break PR number', () => {
  const fix = createGitFixture()
  try {
    for (const n of [1, 2, 3]) {
      git(fix.workDir, ['checkout', '-b', `feat-${n}`, 'main', '--quiet'])
      writeFileSync(join(fix.workDir, `f${n}.txt`), `${n}\n`)
      git(fix.workDir, ['add', `f${n}.txt`])
      git(fix.workDir, ['commit', '-m', `f${n}`, '--quiet'])
      git(fix.workDir, ['push', '-u', 'origin', `feat-${n}`, '--quiet'])
    }

    const res = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        // PR 3: re-labeled at 03:00 (latest wins over earlier 00:30)
        pr(3, {
          headRefName: 'feat-3',
          headRefOid: fix.headOf('feat-3'),
          timeline: [
            { event: 'labeled', label: { name: READY }, created_at: '2026-01-01T00:30:00Z' },
            { event: 'labeled', label: { name: READY }, created_at: '2026-01-01T03:00:00Z' },
          ],
        }),
        // PR 2: tied with PR 1 at 02:00 -> PR 1 wins tie-break by lower number
        pr(2, {
          headRefName: 'feat-2',
          headRefOid: fix.headOf('feat-2'),
          timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T02:00:00Z' }],
        }),
        // PR 1: no timeline event -> falls back to createdAt = 02:00
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: fix.headOf('feat-1'),
          createdAt: '2026-01-01T02:00:00Z',
          timeline: [],
        }),
      ],
    })
    assertOk(res, /FIFO queue order: #1, #2, #3/)
    assert.ok(labelsOf(res.scenario, 1).includes(PROCESSING))
    assert.ok(!labelsOf(res.scenario, 2).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('fork PRs are evicted cleanly without attempting git push and next PR is claimed', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'f2.txt'), '2\n')
    git(fix.workDir, ['add', 'f2.txt'])
    git(fix.workDir, ['commit', '-m', 'f2', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])

    const res = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          isCrossRepository: true,
          headRepository: { name: 'example' },
          headRepositoryOwner: { login: 'contributor' },
        }),
        pr(2, { headRefName: 'feat-2', headRefOid: fix.headOf('feat-2') }),
      ],
    })
    assertOk(res, /Fork pull requests/)
    assert.deepEqual(labelsOf(res.scenario, 1), [ACTION_REQUIRED])
    assert.match(
      res.scenario.comments?.[0]?.body || '',
      /^<!-- merge-queue:evicted head=[0-9a-f]{40} reason=fork_pr -->/,
    )
    assert.ok(labelsOf(res.scenario, 2).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('require_review=false (default) allows REVIEW_REQUIRED and CHANGES_REQUESTED; require_review=true enforces both', () => {
  const fix = createGitFixture()
  try {
    for (const n of [1, 2]) {
      git(fix.workDir, ['checkout', '-b', `feat-${n}`, 'main', '--quiet'])
      writeFileSync(join(fix.workDir, `f${n}.txt`), `${n}\n`)
      git(fix.workDir, ['add', `f${n}.txt`])
      git(fix.workDir, ['commit', '-m', `f${n}`, '--quiet'])
      git(fix.workDir, ['push', '-u', 'origin', `feat-${n}`, '--quiet'])
    }

    // Default (require_review=false): claims PR 1 despite CHANGES_REQUESTED
    const relaxed = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [pr(1, { headRefName: 'feat-1', headRefOid: fix.headOf('feat-1'), reviewDecision: 'CHANGES_REQUESTED' })],
    })
    assertOk(relaxed, /Dequeuing PR #1/)
    assert.ok(labelsOf(relaxed.scenario, 1).includes(PROCESSING))

    // Strict (require_review=true): evicts PR 1 (CHANGES_REQUESTED) and skips PR 2 (REVIEW_REQUIRED)
    const strict = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, { headRefName: 'feat-1', headRefOid: fix.headOf('feat-1'), reviewDecision: 'CHANGES_REQUESTED' }),
          pr(2, { headRefName: 'feat-2', headRefOid: fix.headOf('feat-2'), reviewDecision: 'REVIEW_REQUIRED' }),
        ],
      },
      { MQ_REQUIRE_REVIEW: 'true' },
    )
    assertOk(strict, /No eligible PRs/)
    assert.deepEqual(labelsOf(strict.scenario, 1), [ACTION_REQUIRED])
    assert.deepEqual(labelsOf(strict.scenario, 2), [READY])
  } finally {
    fix.cleanup()
  }
})

test('block_labels disarms blocked candidates, skips drafts, and holds in-flight claim if disable-auto fails', () => {
  const res = run('dequeue', {
    prs: [
      pr(1, { labels: [{ name: READY }, { name: 'Dont Merge' }], autoMergeRequest: { enabledBy: 'human' } }),
      pr(2, { isDraft: true }),
    ],
  })
  assertOk(res, /No eligible PRs/)
  assert.deepEqual(res.scenario.mergeOps, [{ pr: 1, args: ['1', '--disable-auto'] }])

  // In-flight PR gaining block label where disable-auto fails keeps claim
  const stuck = run('check-completion', {
    disableMergeError: 'transient 502',
    prs: [
      pr(3, {
        labels: [{ name: READY }, { name: PROCESSING }, { name: 'do not merge' }],
        autoMergeRequest: { enabledBy: 'queue' },
      }),
    ],
  })
  assertOk(stuck, /auto-merge could not be disabled\. Keeping the claim/)
  assert.ok(labelsOf(stuck.scenario, 3).includes(PROCESSING))

  // In-flight PR gaining block label where disable-auto succeeds releases claim and keeps ready
  const released = run('check-completion', {
    prs: [
      pr(3, {
        labels: [{ name: READY }, { name: PROCESSING }, { name: 'do not merge' }],
        autoMergeRequest: { enabledBy: 'queue' },
      }),
    ],
  })
  assertOk(released, /Releasing the claim/)
  assert.deepEqual(labelsOf(released.scenario, 3), [READY, 'do not merge'])
})

// ---- stateless in-flight discovery & deduplication ----

test('findInFlightPr ignores non-PR issues and other base branches, deduplicates >1 keeping oldest', () => {
  const res = run('check-completion', {
    nonPrIssues: [{ number: 999 }],
    prs: [
      pr(10, {
        baseRefName: 'release',
        labels: [{ name: READY }, { name: PROCESSING }],
      }),
      pr(20, {
        createdAt: '2026-01-02T00:00:00Z',
        labels: [{ name: READY }, { name: PROCESSING }],
        autoMergeRequest: { enabledBy: 'queue' },
      }),
      pr(15, {
        createdAt: '2026-01-01T00:00:00Z',
        labels: [{ name: READY }, { name: PROCESSING }],
        autoMergeRequest: { enabledBy: 'queue' },
      }),
    ],
  })
  assertOk(res, /keeping oldest #15 and cleaning up extra #20/)
  assert.ok(labelsOf(res.scenario, 15).includes(PROCESSING))
  assert.ok(!labelsOf(res.scenario, 20).includes(PROCESSING))
  assert.ok(labelsOf(res.scenario, 10).includes(PROCESSING))
  assert.ok(res.scenario.mergeOps?.some((op) => op.pr === 20 && op.args.includes('--disable-auto')))
})

// ---- GraphQL check evaluation & evidence/ prefix filtering ----

test('check-completion uses MQ_GITHUB_TOKEN, ignores evidence/ checks, paginates GraphQL, and evicts on real failures', () => {
  // Failing evidence/ check is IGNORED; passing + neutral + skipped pass!
  const ignoredRes = run('check-completion', {
    prs: [
      pr(1, {
        labels: [{ name: READY }, { name: PROCESSING }],
        autoMergeRequest: null,
        rollupPages: [
          [
            { __typename: 'CheckRun', name: 'evidence/capture', status: 'COMPLETED', conclusion: 'FAILURE' },
            { __typename: 'StatusContext', context: 'evidence/status', state: 'ERROR' },
            { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'NEUTRAL' },
          ],
          [
            { __typename: 'CheckRun', name: 'skip-job', status: 'COMPLETED', conclusion: 'SKIPPED' },
            { __typename: 'StatusContext', context: 'external/ci', state: 'SUCCESS' },
          ],
        ],
      }),
    ],
  })
  assertOk(ignoredRes, /Enabling auto-merge/)
  assert.deepEqual(ignoredRes.scenario.graphqlTokens, ['default-gha-token', 'default-gha-token'])
  assert.ok(labelsOf(ignoredRes.scenario, 1).includes(PROCESSING))
  assert.ok(ignoredRes.scenario.mergeOps?.some((op) => op.pr === 1 && op.args.includes('--auto')))

  // Real StatusContext ERROR + CheckRun TIMED_OUT evicts!
  const failRes = run('check-completion', {
    prs: [
      pr(1, {
        labels: [{ name: READY }, { name: PROCESSING }],
        rollupNodes: [
          { __typename: 'CheckRun', name: 'e2e', status: 'COMPLETED', conclusion: 'TIMED_OUT' },
          { __typename: 'StatusContext', context: 'deploy-gate', state: 'ERROR' },
        ],
      }),
    ],
  })
  assertOk(failRes, /Check\(s\) failed.*e2e, deploy-gate/)
  assert.deepEqual(labelsOf(failRes.scenario, 1), [ACTION_REQUIRED])
  assert.match(
    failRes.scenario.comments?.[0]?.body || '',
    /^<!-- merge-queue:evicted head=[0-9a-f]{40} reason=checks_failed -->/,
  )
})

// ---- cancelled checks + authoritative run_attempt ----

test('cancelled checks rerun via MQ_GITHUB_TOKEN while run_attempt <= max_check_reruns, evict when exceeded', () => {
  const cancelledNode = {
    __typename: 'CheckRun' as const,
    name: 'test',
    status: 'COMPLETED',
    conclusion: 'CANCELLED',
    detailsUrl: 'https://github.com/mouriya-devops/example/actions/runs/555/job/1',
  }

  // run_attempt = 2 <= max_check_reruns (2) -> rerun allowed (starts attempt 3)
  const rerunRes = run('check-completion', {
    prs: [
      pr(1, {
        labels: [{ name: READY }, { name: PROCESSING }],
        rollupNodes: [cancelledNode],
        workflowRuns: [{ id: 555, status: 'completed', conclusion: 'cancelled', run_attempt: 2 }],
      }),
    ],
  })
  assertOk(rerunRes, /re-run cancelled workflow run 555/)
  assert.deepEqual(rerunRes.scenario.runsTokens, ['default-gha-token'])
  assert.deepEqual(rerunRes.scenario.reruns, [{ id: '555', token: 'default-gha-token' }])
  assert.ok(labelsOf(rerunRes.scenario, 1).includes(PROCESSING))

  // run_attempt = 3 > max_check_reruns (2) -> evict!
  const evictRes = run('check-completion', {
    prs: [
      pr(1, {
        labels: [{ name: READY }, { name: PROCESSING }],
        rollupNodes: [cancelledNode],
        workflowRuns: [{ id: 555, status: 'completed', conclusion: 'cancelled', run_attempt: 3 }],
      }),
    ],
  })
  assertOk(evictRes, /kept ending cancelled/)
  assert.deepEqual(labelsOf(evictRes.scenario, 1), [ACTION_REQUIRED])
  assert.match(
    evictRes.scenario.comments?.[0]?.body || '',
    /^<!-- merge-queue:evicted head=[0-9a-f]{40} reason=checks_cancelled -->/,
  )

  // Run still in_progress -> wait without double-rerunning
  const inProgRes = run('check-completion', {
    prs: [
      pr(1, {
        labels: [{ name: READY }, { name: PROCESSING }],
        rollupNodes: [cancelledNode],
        workflowRuns: [{ id: 555, status: 'in_progress', conclusion: null, run_attempt: 2 }],
      }),
    ],
  })
  assertOk(inProgRes, /already underway/)
  assert.equal(inProgRes.scenario.reruns, undefined)

  // Cancelled + pending sibling -> wait for set to settle
  const pendingMix = run('check-completion', {
    prs: [
      pr(1, {
        labels: [{ name: READY }, { name: PROCESSING }],
        rollupNodes: [
          cancelledNode,
          { __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: null },
        ],
      }),
    ],
  })
  assertOk(pendingMix, /still pending\. Waiting for the set to settle/)
  assert.equal(pendingMix.scenario.reruns, undefined)
})

// ---- watchdog ----

test('watchdog uses max(processing_label, committedDate), soft-requeues stale pending, and evicts stale green', () => {
  const nowIso = new Date().toISOString()
  const oldIso = '2020-01-01T00:00:00Z'

  // Old processing_label, fresh committedDate (from recent rebase) -> NOT stale!
  const freshCommit = run('watchdog', {
    prs: [
      pr(1, {
        labels: [{ name: READY }, { name: PROCESSING }],
        autoMergeRequest: { enabledBy: 'queue' },
        committedDate: nowIso,
        timeline: [{ event: 'labeled', label: { name: PROCESSING }, created_at: oldIso }],
      }),
    ],
  })
  assertOk(freshCommit, /under the 90m threshold/)
  assert.ok(labelsOf(freshCommit.scenario, 1).includes(PROCESSING))

  // Stale with pending checks -> soft-requeue (remove processing, disarm auto-merge, keep ready, chain dequeue!)
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'f2.txt'), '2\n')
    git(fix.workDir, ['add', 'f2.txt'])
    git(fix.workDir, ['commit', '-m', 'f2', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])

    const stalePending = run('watchdog', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          labels: [{ name: READY }, { name: PROCESSING }],
          autoMergeRequest: { enabledBy: 'queue' },
          committedDate: oldIso,
          timeline: [{ event: 'labeled', label: { name: PROCESSING }, created_at: oldIso }],
          rollupNodes: [{ __typename: 'CheckRun', name: 'slow-e2e', status: 'IN_PROGRESS', conclusion: null }],
        }),
        pr(2, { headRefName: 'feat-2', headRefOid: fix.headOf('feat-2') }),
      ],
    })
    assertOk(stalePending, /Soft-requeueing/)
    assert.deepEqual(labelsOf(stalePending.scenario, 1), [READY])
    assert.ok(stalePending.scenario.mergeOps?.some((op) => op.pr === 1 && op.args.includes('--disable-auto')))
    assert.ok(labelsOf(stalePending.scenario, 2).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }

  // Stale with all checks green (something else blocking merge) -> diagnostic eviction
  const staleGreen = run('watchdog', {
    prs: [
      pr(1, {
        labels: [{ name: READY }, { name: PROCESSING }],
        autoMergeRequest: { enabledBy: 'queue' },
        mergeStateStatus: 'BLOCKED',
        committedDate: oldIso,
        timeline: [{ event: 'labeled', label: { name: PROCESSING }, created_at: oldIso }],
      }),
    ],
  })
  assertOk(staleGreen, /Stuck in the merge queue for over 90 minutes/)
  assert.deepEqual(labelsOf(staleGreen.scenario, 1), [ACTION_REQUIRED])
  assert.match(
    staleGreen.scenario.comments?.[0]?.body || '',
    /^<!-- merge-queue:evicted head=[0-9a-f]{40} reason=stale -->/,
  )

  // Idle watchdog kicks dequeue
  const idle = run('watchdog', { prs: [] })
  assertOk(idle, /Queue is idle\. Trying a dequeue/)
})

// ---- cleanup ----

test('cleanup handles closed, unlabeled, synchronize, and labeled block events', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'f2.txt'), '2\n')
    git(fix.workDir, ['add', 'f2.txt'])
    git(fix.workDir, ['commit', '-m', 'f2', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])

    // closed -> removes processing label and claims PR 2
    const closedRes = run(
      'cleanup',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, { state: 'MERGED', labels: [{ name: READY }, { name: PROCESSING }] }),
          pr(2, { headRefName: 'feat-2', headRefOid: fix.headOf('feat-2') }),
        ],
      },
      { MQ_EVENT_PR_NUMBER: '1', MQ_EVENT_ACTION: 'closed' },
    )
    assertOk(closedRes, /closed\/merged/)
    assert.ok(!labelsOf(closedRes.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(closedRes.scenario, 2).includes(PROCESSING))

    // unlabeled (ready removed) -> disarms auto-merge, removes processing, advances queue
    const unlabeledRes = run(
      'cleanup',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, { labels: [{ name: PROCESSING }], autoMergeRequest: { enabledBy: 'queue' } }),
          pr(2, { headRefName: 'feat-2', headRefOid: fix.headOf('feat-2') }),
        ],
      },
      { MQ_EVENT_PR_NUMBER: '1', MQ_EVENT_ACTION: 'unlabeled' },
    )
    assertOk(unlabeledRes, /Clearing in-flight claim/)
    assert.ok(!labelsOf(unlabeledRes.scenario, 1).includes(PROCESSING))
    assert.ok(unlabeledRes.scenario.mergeOps?.some((op) => op.pr === 1 && op.args.includes('--disable-auto')))
    assert.ok(labelsOf(unlabeledRes.scenario, 2).includes(PROCESSING))

    // synchronize -> keeps claim and does NOT blindly arm auto-merge
    const syncRes = run(
      'cleanup',
      {
        prs: [pr(1, { labels: [{ name: READY }, { name: PROCESSING }], autoMergeRequest: null })],
      },
      { MQ_EVENT_PR_NUMBER: '1', MQ_EVENT_ACTION: 'synchronize' },
    )
    assertOk(syncRes, /Synchronize on in-flight PR #1/)
    assert.ok(labelsOf(syncRes.scenario, 1).includes(PROCESSING))
    assert.equal(syncRes.scenario.mergeOps, undefined)

    // labeled with block label -> releases claim immediately
    const blockRes = run(
      'cleanup',
      {
        prs: [
          pr(1, {
            labels: [{ name: READY }, { name: PROCESSING }, { name: 'dont merge' }],
            autoMergeRequest: { enabledBy: 'queue' },
          }),
        ],
      },
      { MQ_EVENT_PR_NUMBER: '1', MQ_EVENT_ACTION: 'labeled' },
    )
    assertOk(blockRes, /Releasing the claim/)
    assert.ok(!labelsOf(blockRes.scenario, 1).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

// ---- dry-run & recursion guard ----

test('dry_run makes zero mutations and stops chained re-entry cleanly', () => {
  const res = run(
    'check-completion',
    {
      prs: [
        pr(1, {
          labels: [{ name: READY }, { name: PROCESSING }],
          rollupNodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }],
        }),
      ],
    },
    { MQ_DRY_RUN: 'true' },
  )
  assertOk(res, /\[dry-run\] claim on PR #1 would have been released/)
  assert.deepEqual(labelsOf(res.scenario, 1), [READY, PROCESSING])
  assert.equal(res.scenario.comments, undefined)
  assert.equal(res.scenario.mergeOps, undefined)
})

test('maintainInFlight rebases BEHIND PR during dequeue/watchdog without false stale eviction', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'feat1.txt'), 'hello\n')
    git(fix.workDir, ['add', 'feat1.txt'])
    git(fix.workDir, ['commit', '-m', 'feat1', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead = fix.headOf('feat-1')

    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-advanced\n')
    git(fix.workDir, ['commit', '-am', 'main advance', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])

    // Watchdog on a BEHIND PR with very old timestamps: rebases and stops (outcome=acted), does NOT evict!
    const res = run('watchdog', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: oldHead,
          labels: [{ name: READY }, { name: PROCESSING }],
          mergeStateStatus: 'BEHIND',
          autoMergeRequest: { enabledBy: 'queue' },
          committedDate: '2020-01-01T00:00:00Z',
          timeline: [{ event: 'labeled', label: { name: PROCESSING }, created_at: '2020-01-01T00:00:00Z' }],
        }),
      ],
    })
    assertOk(res, /Rebased PR #1 onto main/)
    assert.match(res.stdout, /outcome=acted/)
    assert.notEqual(fix.headOf('feat-1'), oldHead)
    assert.ok(labelsOf(res.scenario, 1).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('maintainInFlight handles ready-label removal, draft conversion, DIRTY conflict, require_review mid-flight, and GraphQL errors', () => {
  // Ready label removed while in flight -> disarms auto-merge and removes processing
  const noReady = run('check-completion', {
    prs: [pr(1, { labels: [{ name: PROCESSING }], autoMergeRequest: { enabledBy: 'queue' } })],
  })
  assertOk(noReady, /no longer has/)
  assert.deepEqual(labelsOf(noReady.scenario, 1), [])
  assert.ok(noReady.scenario.mergeOps?.some((op) => op.pr === 1 && op.args.includes('--disable-auto')))

  // Converted to draft while in flight -> soft-requeue
  const drafted = run('check-completion', {
    prs: [pr(1, { labels: [{ name: READY }, { name: PROCESSING }], isDraft: true })],
  })
  assertOk(drafted, /converted to draft/)
  assert.deepEqual(labelsOf(drafted.scenario, 1), [READY])

  // Became DIRTY while in flight -> evict
  const dirty = run('check-completion', {
    prs: [pr(1, { labels: [{ name: READY }, { name: PROCESSING }], mergeStateStatus: 'DIRTY' })],
  })
  assertOk(dirty, /became CONFLICTING\/DIRTY/)
  assert.deepEqual(labelsOf(dirty.scenario, 1), [ACTION_REQUIRED])

  // require_review=true mid-flight: REVIEW_REQUIRED soft-requeues, CHANGES_REQUESTED evicts
  const revReq = run(
    'check-completion',
    { prs: [pr(1, { labels: [{ name: READY }, { name: PROCESSING }], reviewDecision: 'REVIEW_REQUIRED' })] },
    { MQ_REQUIRE_REVIEW: 'true' },
  )
  assertOk(revReq, /reviewDecision=REVIEW_REQUIRED/)
  assert.deepEqual(labelsOf(revReq.scenario, 1), [READY])

  const changesReq = run(
    'check-completion',
    { prs: [pr(1, { labels: [{ name: READY }, { name: PROCESSING }], reviewDecision: 'CHANGES_REQUESTED' })] },
    { MQ_REQUIRE_REVIEW: 'true' },
  )
  assertOk(changesReq, /reviewDecision=CHANGES_REQUESTED/)
  assert.deepEqual(labelsOf(changesReq.scenario, 1), [ACTION_REQUIRED])
  assert.match(
    changesReq.scenario.comments?.[0]?.body || '',
    /^<!-- merge-queue:evicted head=[0-9a-f]{40} reason=review_blocked -->/,
  )

  // Transient GraphQL error keeps claim cleanly with exit 0
  const gqlErr = run('check-completion', {
    prs: [pr(1, { labels: [{ name: READY }, { name: PROCESSING }], graphqlError: '502 Bad Gateway' })],
  })
  assertOk(gqlErr, /Could not read status checks.*Leaving the claim/)
  assert.ok(labelsOf(gqlErr.scenario, 1).includes(PROCESSING))
})

test('watchdog rerunning stale cancelled check stops cleanly without double eviction', () => {
  const res = run('watchdog', {
    prs: [
      pr(1, {
        labels: [{ name: READY }, { name: PROCESSING }],
        committedDate: '2020-01-01T00:00:00Z',
        timeline: [{ event: 'labeled', label: { name: PROCESSING }, created_at: '2020-01-01T00:00:00Z' }],
        rollupNodes: [
          {
            __typename: 'CheckRun',
            name: 'test',
            status: 'COMPLETED',
            conclusion: 'CANCELLED',
            detailsUrl: 'https://github.com/mouriya-devops/example/actions/runs/777/job/1',
          },
        ],
        workflowRuns: [{ id: 777, status: 'completed', conclusion: 'cancelled', run_attempt: 1 }],
      }),
    ],
  })
  assertOk(res, /re-run cancelled workflow run 777/)
  assert.match(res.stdout, /outcome=acted/)
  assert.ok(labelsOf(res.scenario, 1).includes(PROCESSING))
  assert.equal(res.scenario.comments, undefined)
})

test('cleanup ignores other target branches, non-processing PRs, and missing PR number', () => {
  assertOk(run('cleanup', { prs: [] }), /No MQ_EVENT_PR_NUMBER/)
  assertOk(
    run(
      'cleanup',
      { prs: [pr(1, { baseRefName: 'other', labels: [{ name: PROCESSING }] })] },
      { MQ_EVENT_PR_NUMBER: '1', MQ_EVENT_ACTION: 'closed' },
    ),
    /targets "other", not "main"/,
  )
  assertOk(
    run(
      'cleanup',
      { prs: [pr(1, { labels: [{ name: READY }] })] },
      { MQ_EVENT_PR_NUMBER: '1', MQ_EVENT_ACTION: 'unlabeled' },
    ),
    /does not carry/,
  )
})

test('dequeue caps recursion depth and handles slurp fallback when gh lacks --slurp', () => {
  const capped = run(
    'check-completion',
    {
      prs: [
        pr(1, {
          labels: [{ name: READY }, { name: PROCESSING }],
          rollupNodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }],
        }),
      ],
    },
    { MQ_MAX_DEQUEUE_RECURSION_DEPTH: '0' },
  )
  assertOk(capped, /Reached max recursion depth \(0\)/)

  // Non-slurp timeline pagination fallback
  const noSlurp = run('dequeue', {
    slurp: false,
    prs: [pr(1, { isDraft: true })],
  })
  assertOk(noSlurp, /Skipping PR #1/)
})

test('enableAutoMerge falls back to direct merge on clean status when all non-ignored checks pass, and advances queue', () => {
  const fix = createGitFixture()
  try {
    for (const n of [1, 2]) {
      git(fix.workDir, ['checkout', '-b', `feat-${n}`, 'main', '--quiet'])
      writeFileSync(join(fix.workDir, `f${n}.txt`), `${n}\n`)
      git(fix.workDir, ['add', `f${n}.txt`])
      git(fix.workDir, ['commit', '-m', `f${n}`, '--quiet'])
      git(fix.workDir, ['push', '-u', 'origin', `feat-${n}`, '--quiet'])
    }
    const head1 = fix.headOf('feat-1')
    const head2 = fix.headOf('feat-2')

    // PR 1 is already up to date & green (failing evidence/ check ignored); --auto throws clean status -> direct merge!
    const res = run('dequeue', {
      gitBareRepo: fix.bareDir,
      enableMergeError: 'GraphQL: Pull request is in clean status (enablePullRequestAutoMerge)',
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: head1,
          rollupNodes: [
            { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
            { __typename: 'CheckRun', name: 'evidence/pack', status: 'COMPLETED', conclusion: 'FAILURE' },
          ],
        }),
        pr(2, {
          headRefName: 'feat-2',
          headRefOid: head2,
          rollupNodes: [{ __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS', conclusion: null }],
        }),
      ],
    })
    assertOk(res, /merging directly/)
    assert.deepEqual(res.scenario.mergeOps?.[0], { pr: 1, args: ['1', '--auto', '--squash'] })
    assert.deepEqual(res.scenario.mergeOps?.[1], {
      pr: 1,
      args: ['1', '--squash', '--delete-branch', '--match-head-commit', head1],
    })
    assert.equal(res.scenario.prs?.[0]?.state, 'MERGED')
    assert.ok(!labelsOf(res.scenario, 1).includes(PROCESSING))
    assert.ok(!labelsOf(res.scenario, 1).includes(READY))
    // Queue advanced to PR 2, which has a pending check -> refused direct merge fallback!
    assert.ok(labelsOf(res.scenario, 2).includes(PROCESSING))
    assert.equal(res.scenario.prs?.[1]?.state, 'OPEN')
    assert.match(res.stdout, /Refusing direct merge fallback on PR #2.*test:pending/)
  } finally {
    fix.cleanup()
  }
})

test('enableAutoMerge refuses direct merge fallback on clean status when a check is failing or pending', () => {
  const pendingRes = run('check-completion', {
    enableMergeError: 'GraphQL: Pull request is already mergeable',
    prs: [
      pr(1, {
        labels: [{ name: READY }, { name: PROCESSING }],
        autoMergeRequest: null,
        rollupNodes: [{ __typename: 'CheckRun', name: 'ci', status: 'QUEUED', conclusion: null }],
      }),
    ],
  })
  assertOk(pendingRes, /Refusing direct merge fallback on PR #1.*ci:pending/)
  assert.deepEqual(pendingRes.scenario.mergeOps, [{ pr: 1, args: ['1', '--auto', '--squash'] }])
  assert.equal(pendingRes.scenario.prs?.[0]?.state, 'OPEN')
})

test('dequeue checks authoritative git ancestry for in-flight PR even when GitHub mergeStateStatus lags as CLEAN', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'feat1.txt'), 'hello\n')
    git(fix.workDir, ['add', 'feat1.txt'])
    git(fix.workDir, ['commit', '-m', 'feat1', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead = fix.headOf('feat-1')

    // External push advances main while GitHub has not refreshed mergeStateStatus to BEHIND yet
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'external-push\n')
    git(fix.workDir, ['commit', '-am', 'external push', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])
    const mainHead = fix.headOf('main')

    const res = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: oldHead,
          labels: [{ name: READY }, { name: PROCESSING }],
          mergeStateStatus: 'CLEAN',
          autoMergeRequest: { enabledBy: 'queue' },
        }),
      ],
    })
    assertOk(res, /Checking authoritative git ancestry/)
    assert.match(res.stdout, /Rebased PR #1 onto main/)
    const newHead = fix.headOf('feat-1')
    assert.notEqual(newHead, oldHead)
    const parents = git(fix.bareDir, ['rev-list', '--parents', '-n', '1', newHead]).split(' ').slice(1)
    assert.deepEqual(parents, [mainHead])
    assert.deepEqual(res.scenario.mergeOps, [
      { pr: 1, args: ['1', '--disable-auto'] },
      { pr: 1, args: ['1', '--auto', '--squash'] },
    ])
  } finally {
    fix.cleanup()
  }
})

// ---- require_checks=false (checkless / GitHub Free private repos) & hardened require_checks=true fallback ----

test('require_checks=false: rebase with u0 preserved direct-merges with --match-head-commit without --auto and advances queue', () => {
  const fix = createGitFixture()
  try {
    // PR 1 adds a file from initial main
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'feat1.txt'), 'feat-1\n')
    git(fix.workDir, ['add', 'feat1.txt'])
    git(fix.workDir, ['commit', '-m', 'add feat1', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead1 = fix.headOf('feat-1')

    // main advances on unrelated file so PR 1 must rebase
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-2\n')
    git(fix.workDir, ['commit', '-am', 'advance main', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])
    const mainHead = fix.headOf('main')

    // PR 2 is already based on latest main
    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'feat2.txt'), 'feat-2\n')
    git(fix.workDir, ['add', 'feat2.txt'])
    git(fix.workDir, ['commit', '-m', 'add feat2', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])
    const head2 = fix.headOf('feat-2')

    const res = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        enableMergeError: 'GraphQL: Pull request Auto merge is not allowed for this repository',
        prs: [
          pr(1, { headRefName: 'feat-1', headRefOid: oldHead1, rollupNodes: [] }),
          pr(2, { headRefName: 'feat-2', headRefOid: head2, rollupNodes: [] }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false' },
    )
    assertOk(res, /Directly merged PR #1/)
    const newHead1 = fix.headOf('feat-1')
    assert.notEqual(newHead1, oldHead1)
    const parents = git(fix.bareDir, ['rev-list', '--parents', '-n', '1', newHead1]).split(' ').slice(1)
    assert.deepEqual(parents, [mainHead])

    // Must NEVER call --auto
    assert.ok(
      !(res.scenario.mergeOps || []).some((op) => op.args.includes('--auto')),
      `unexpected --auto call: ${JSON.stringify(res.scenario.mergeOps)}`,
    )
    assert.deepEqual(res.scenario.mergeOps, [
      { pr: 1, args: ['1', '--squash', '--delete-branch', '--match-head-commit', newHead1] },
      { pr: 2, args: ['2', '--squash', '--delete-branch', '--match-head-commit', head2] },
    ])
    assert.equal(res.scenario.prs?.[0]?.state, 'MERGED')
    assert.equal(res.scenario.prs?.[1]?.state, 'MERGED')
    assert.ok(!labelsOf(res.scenario, 1).includes(PROCESSING))
    assert.ok(!labelsOf(res.scenario, 2).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('require_checks=false: u0 divergence with verify_patch_id=true still refuses push, evicts, and advances queue', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-shared\n')
    git(fix.workDir, ['commit', '-am', 'shared change', '--quiet'])
    writeFileSync(join(fix.workDir, 'unique.txt'), 'unique\n')
    git(fix.workDir, ['add', 'unique.txt'])
    git(fix.workDir, ['commit', '-m', 'unique change', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead1 = fix.headOf('feat-1')

    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-shared\n')
    git(fix.workDir, ['commit', '-am', 'main lands shared change', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])

    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'pr2.txt'), 'pr2\n')
    git(fix.workDir, ['add', 'pr2.txt'])
    git(fix.workDir, ['commit', '-m', 'pr2', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])
    const head2 = fix.headOf('feat-2')

    const res = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, { headRefName: 'feat-1', headRefOid: oldHead1, rollupNodes: [] }),
          pr(2, { headRefName: 'feat-2', headRefOid: head2, rollupNodes: [] }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false', MQ_VERIFY_PATCH_ID: 'true' },
    )
    assertOk(res, /changed zero-context patch-id/)
    assert.equal(fix.headOf('feat-1'), oldHead1)
    assert.equal(res.scenario.prs?.[0]?.state, 'OPEN')
    assert.deepEqual(labelsOf(res.scenario, 1), [ACTION_REQUIRED])
    assert.match(
      res.scenario.comments?.[0]?.body || '',
      new RegExp(`^<!-- merge-queue:evicted head=${oldHead1} reason=patch_changed -->`),
    )
    // PR 2 was chained and direct-merged without --auto
    assert.ok(!(res.scenario.mergeOps || []).some((op) => op.args.includes('--auto')))
    assert.ok(
      (res.scenario.mergeOps || []).some(
        (op) => op.pr === 2 && op.args.includes('--match-head-commit') && op.args.includes(head2),
      ),
    )
    assert.equal(res.scenario.prs?.[1]?.state, 'MERGED')
  } finally {
    fix.cleanup()
  }
})

test('require_checks=false: already up-to-date direct-merges without --auto and still evicts CONFLICTING', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'f1.txt'), '1\n')
    git(fix.workDir, ['add', 'f1.txt'])
    git(fix.workDir, ['commit', '-m', 'f1', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const head1 = fix.headOf('feat-1')

    const okRes = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: head1,
            mergeable: 'UNKNOWN',
            mergeableSequence: ['UNKNOWN', 'MERGEABLE'],
            rollupNodes: [],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false' },
    )
    assertOk(okRes, /Directly merged PR #1/)
    assert.deepEqual(okRes.scenario.mergeOps, [
      { pr: 1, args: ['1', '--squash', '--delete-branch', '--match-head-commit', head1] },
    ])
    assert.equal(okRes.scenario.prs?.[0]?.state, 'MERGED')
    assert.ok(!labelsOf(okRes.scenario, 1).includes(PROCESSING))

    // CONFLICTING still evicts without attempting direct merge
    const conflictRes = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: head1,
            mergeable: 'UNKNOWN',
            mergeableSequence: ['CONFLICTING'],
            rollupNodes: [],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false' },
    )
    assertOk(conflictRes, /reported CONFLICTING/)
    assert.deepEqual(labelsOf(conflictRes.scenario, 1), [ACTION_REQUIRED])
    assert.equal(conflictRes.scenario.prs?.[0]?.state, 'OPEN')

    // DRY_RUN logs [dry-run] would direct merge and makes zero mutations
    const dryRes = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [pr(1, { headRefName: 'feat-1', headRefOid: head1, rollupNodes: [] })],
      },
      { MQ_REQUIRE_CHECKS: 'false', MQ_DRY_RUN: 'true' },
    )
    assertOk(dryRes, /\[dry-run\] would direct merge PR #1/)
    assert.equal(dryRes.scenario.mergeOps, undefined)
  } finally {
    fix.cleanup()
  }
})

test('require_checks=false: maintainInFlight (watchdog) direct-merges without --auto and handles merge errors', () => {
  const head1 = '1111111111111111111111111111111111111111'

  // Watchdog on up-to-date mergeable in-flight PR -> direct merge, never calls --auto
  const okRes = run(
    'watchdog',
    {
      prs: [
        pr(1, {
          headRefOid: head1,
          labels: [{ name: READY }, { name: PROCESSING }],
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          rollupNodes: [],
        }),
      ],
    },
    { MQ_REQUIRE_CHECKS: 'false' },
  )
  assertOk(okRes, /Directly merged PR #1/)
  assert.deepEqual(okRes.scenario.mergeOps, [
    { pr: 1, args: ['1', '--squash', '--delete-branch', '--match-head-commit', head1] },
  ])
  assert.equal(okRes.scenario.prs?.[0]?.state, 'MERGED')
  assert.ok(!labelsOf(okRes.scenario, 1).includes(PROCESSING))

  // Transient direct-merge failure releases PROCESSING_LABEL (keeps READY) so next pass retries
  const transientRes = run(
    'watchdog',
    {
      directMergeError: 'GraphQL: Head branch was modified (mergePullRequest)',
      prs: [
        pr(1, {
          headRefOid: head1,
          labels: [{ name: READY }, { name: PROCESSING }],
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          rollupNodes: [],
        }),
      ],
    },
    { MQ_REQUIRE_CHECKS: 'false' },
  )
  assertOk(transientRes, /Releasing "merge-queue: processing" on PR #1/)
  assert.deepEqual(labelsOf(transientRes.scenario, 1), [READY])
  assert.equal(transientRes.scenario.prs?.[0]?.state, 'OPEN')

  // Conflict error on direct merge evicts with reason=conflict
  const conflictRes = run(
    'watchdog',
    {
      directMergeError: 'Pull request is not mergeable: merge conflict',
      prs: [
        pr(1, {
          headRefOid: head1,
          labels: [{ name: READY }, { name: PROCESSING }],
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          rollupNodes: [],
        }),
      ],
    },
    { MQ_REQUIRE_CHECKS: 'false' },
  )
  assertOk(conflictRes, /Direct merge onto `main` failed because the PR is conflicting/)
  assert.deepEqual(labelsOf(conflictRes.scenario, 1), [ACTION_REQUIRED])
  assert.match(
    conflictRes.scenario.comments?.[0]?.body || '',
    new RegExp(`^<!-- merge-queue:evicted head=${head1} reason=conflict -->`),
  )

  // Permission error on direct merge fails closed (non-zero exit)
  const permRes = run(
    'watchdog',
    {
      directMergeError: 'HTTP 403: Resource not accessible by integration',
      prs: [
        pr(1, {
          headRefOid: head1,
          labels: [{ name: READY }, { name: PROCESSING }],
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          rollupNodes: [],
        }),
      ],
    },
    { MQ_REQUIRE_CHECKS: 'false' },
  )
  assert.notEqual(permRes.status, 0)
})

test('require_checks=true: clean status or auto-merge not allowed with 0 checks refuses direct merge and waits; merges once checks pass', () => {
  // 0 checks + clean status right after rebase on dequeue -> MUST NOT merge prematurely!
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'f1.txt'), '1\n')
    git(fix.workDir, ['add', 'f1.txt'])
    git(fix.workDir, ['commit', '-m', 'f1', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead = fix.headOf('feat-1')

    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-2\n')
    git(fix.workDir, ['commit', '-am', 'advance main', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])

    const postRebaseZero = run('dequeue', {
      gitBareRepo: fix.bareDir,
      enableMergeError: 'GraphQL: Pull request is in clean status (enablePullRequestAutoMerge)',
      prs: [pr(1, { headRefName: 'feat-1', headRefOid: oldHead, rollupNodes: [] })],
    })
    assertOk(postRebaseZero, /zero non-ignored status checks reported while require_checks=true/)
    assert.deepEqual(postRebaseZero.scenario.mergeOps, [{ pr: 1, args: ['1', '--auto', '--squash'] }])
    assert.equal(postRebaseZero.scenario.prs?.[0]?.state, 'OPEN')
    assert.ok(labelsOf(postRebaseZero.scenario, 1).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }

  // 0 checks + clean status on check-completion -> refuses direct merge and waits
  const cleanZero = run('check-completion', {
    enableMergeError: 'GraphQL: Pull request is in clean status (enablePullRequestAutoMerge)',
    prs: [
      pr(1, {
        labels: [{ name: READY }, { name: PROCESSING }],
        autoMergeRequest: null,
        rollupNodes: [],
      }),
    ],
  })
  assertOk(cleanZero, /zero non-ignored status checks reported while require_checks=true/)
  assert.deepEqual(cleanZero.scenario.mergeOps, [{ pr: 1, args: ['1', '--auto', '--squash'] }])
  assert.equal(cleanZero.scenario.prs?.[0]?.state, 'OPEN')
  assert.ok(labelsOf(cleanZero.scenario, 1).includes(PROCESSING))

  // 0 checks + auto-merge is not allowed (both hyphenated and space variants) -> refuses direct merge and waits
  for (const errMsg of [
    'GraphQL: Pull request auto-merge is not allowed for this repository (enablePullRequestAutoMerge)',
    'GraphQL: Pull request Auto merge is not allowed for this repository (enablePullRequestAutoMerge)',
  ]) {
    const noAutoZero = run('check-completion', {
      enableMergeError: errMsg,
      prs: [
        pr(1, {
          labels: [{ name: READY }, { name: PROCESSING }],
          autoMergeRequest: null,
          rollupNodes: [
            // Only an ignored evidence/ check -> 0 non-ignored checks!
            { __typename: 'CheckRun', name: 'evidence/pack', status: 'COMPLETED', conclusion: 'SUCCESS' },
          ],
        }),
      ],
    })
    assertOk(noAutoZero, /zero non-ignored status checks reported while require_checks=true/)
    assert.deepEqual(noAutoZero.scenario.mergeOps, [{ pr: 1, args: ['1', '--auto', '--squash'] }])
    assert.equal(noAutoZero.scenario.prs?.[0]?.state, 'OPEN')
    assert.ok(labelsOf(noAutoZero.scenario, 1).includes(PROCESSING))
  }

  // auto-merge is not allowed WITH >=1 passing check -> direct merges with --match-head-commit
  const head1 = '2222222222222222222222222222222222222222'
  const noAutoGreen = run('check-completion', {
    enableMergeError: 'GraphQL: Pull request auto-merge is not allowed for this repository',
    prs: [
      pr(1, {
        headRefOid: head1,
        labels: [{ name: READY }, { name: PROCESSING }],
        autoMergeRequest: null,
        rollupNodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      }),
    ],
  })
  assertOk(noAutoGreen, /merging directly/)
  assert.deepEqual(noAutoGreen.scenario.mergeOps, [
    { pr: 1, args: ['1', '--auto', '--squash'] },
    { pr: 1, args: ['1', '--squash', '--delete-branch', '--match-head-commit', head1] },
  ])
  assert.equal(noAutoGreen.scenario.prs?.[0]?.state, 'MERGED')
  assert.ok(!labelsOf(noAutoGreen.scenario, 1).includes(PROCESSING))
})

// ---- 2-phase transactional merge queue (preparing_label) ----

test('preparing: dequeue acquires lock, rebases onto main when u0 is conserved, disarms auto-merge, and never merges', () => {
  const fix = createGitFixture()
  try {
    // PR 1 edits L5 while main edits L3 (context shift changes full patchId, conserves u0 -> push allowed)
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'base.txt'), 'L1\nL2\nL3\nL4\nL5-feat\nL6\nL7\n')
    git(fix.workDir, ['commit', '-am', 'feat edits L5', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead1 = fix.headOf('feat-1')

    // main edits L3 (within 3-line context of L5, clean 3-way rebase preserving u0)
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'base.txt'), 'L1\nL2\nL3-main\nL4\nL5\nL6\nL7\n')
    git(fix.workDir, ['commit', '-am', 'main edits L3', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])
    const mainHead = fix.headOf('main')

    // PR 2 waits behind PR 1 in FIFO order (also preparing)
    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'pr2.txt'), 'pr2\n')
    git(fix.workDir, ['add', 'pr2.txt'])
    git(fix.workDir, ['commit', '-m', 'pr2', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])
    const head2 = fix.headOf('feat-2')

    const res = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: oldHead1,
            labels: [{ name: READY }, { name: PREPARING }],
            autoMergeRequest: { enabledBy: 'human' },
          }),
          pr(2, {
            headRefName: 'feat-2',
            headRefOid: head2,
            labels: [{ name: READY }, { name: PREPARING }],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false', MQ_VERIFY_PATCH_ID: 'true' },
    )
    assertOk(res, /Rebased preparing PR #1 onto main.*Holding transaction lock/)

    const newHead1 = fix.headOf('feat-1')
    assert.notEqual(newHead1, oldHead1)
    const parents = git(fix.bareDir, ['rev-list', '--parents', '-n', '1', newHead1]).split(' ').slice(1)
    assert.deepEqual(parents, [mainHead])

    // PR 1 holds lock, was NOT merged, auto-merge was disarmed and never re-armed; PR 2 stays queued
    assert.equal(res.scenario.prs?.[0]?.state, 'OPEN')
    assert.ok(labelsOf(res.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(res.scenario, 1).includes(PREPARING))
    assert.ok(labelsOf(res.scenario, 1).includes(READY))
    assert.ok(!labelsOf(res.scenario, 2).includes(PROCESSING))
    assert.deepEqual(res.scenario.mergeOps, [{ pr: 1, args: ['1', '--disable-auto'] }])

    // Already up-to-date preparing PR also holds lock without merging even when require_checks=false
    const upToDateRes = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: newHead1,
            labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false' },
    )
    assertOk(upToDateRes, /already up to date with main\. Holding transaction lock without merging/)
    assert.equal(upToDateRes.scenario.prs?.[0]?.state, 'OPEN')
    assert.equal(upToDateRes.scenario.mergeOps, undefined)
    assert.ok(labelsOf(upToDateRes.scenario, 1).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('preparing: CI failures and synchronize keep transaction lock; main hotfix auto-rebases preparing PR without merging', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'feat1.txt'), 'v1\n')
    git(fix.workDir, ['add', 'feat1.txt'])
    git(fix.workDir, ['commit', '-m', 'feat1', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead = fix.headOf('feat-1')

    // 1) check-completion with FAILING CI must NOT evict a preparing PR
    const failCi = run('check-completion', {
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: oldHead,
          labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          rollupNodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }],
        }),
      ],
    })
    assertOk(failCi, /Holding transaction lock without evaluating CI or merging/)
    assert.ok(labelsOf(failCi.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(failCi.scenario, 1).includes(READY))
    assert.ok(!labelsOf(failCi.scenario, 1).includes(ACTION_REQUIRED))
    assert.equal(failCi.scenario.comments, undefined)
    assert.equal(failCi.scenario.mergeOps, undefined)

    // 2) cleanup synchronize on preparing PR must keep PROCESSING_LABEL
    const syncRes = run(
      'cleanup',
      {
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: oldHead,
            labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          }),
        ],
      },
      { MQ_EVENT_PR_NUMBER: '1', MQ_EVENT_ACTION: 'synchronize' },
    )
    assertOk(syncRes, /Synchronize on preparing PR #1.*keeping transaction lock/)
    assert.ok(labelsOf(syncRes.scenario, 1).includes(PROCESSING))

    // 3) cleanup unlabeled when READY_LABEL is still present (e.g., preparing removed) must keep lock
    const unlabeledNonReady = run(
      'cleanup',
      {
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: oldHead,
            labels: [{ name: READY }, { name: PROCESSING }],
          }),
        ],
      },
      { MQ_EVENT_PR_NUMBER: '1', MQ_EVENT_ACTION: 'unlabeled' },
    )
    assertOk(unlabeledNonReady, /still carries "merge-queue: ready"/)
    assert.ok(labelsOf(unlabeledNonReady.scenario, 1).includes(PROCESSING))

    // 4) Hotfix pushed to main -> dequeue (push: [main]) auto-rebases preparing PR onto new main without merging
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'hotfix-on-main\n')
    git(fix.workDir, ['commit', '-am', 'hotfix', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])
    const newMain = fix.headOf('main')

    const hotfixRebase = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: oldHead,
          labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          mergeStateStatus: 'CLEAN', // even if GitHub cache lags!
        }),
      ],
    })
    assertOk(hotfixRebase, /Rebased preparing PR #1 onto main.*Holding transaction lock/)
    const rebasedHead = fix.headOf('feat-1')
    assert.notEqual(rebasedHead, oldHead)
    const parents = git(fix.bareDir, ['rev-list', '--parents', '-n', '1', rebasedHead]).split(' ').slice(1)
    assert.deepEqual(parents, [newMain])
    assert.equal(hotfixRebase.scenario.mergeOps, undefined)
    assert.ok(labelsOf(hotfixRebase.scenario, 1).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('preparing: rebase conflict keeps transaction lock (processing + ready + preparing), disarms auto-merge, posts deduplicated conflict comment with files, and does not dequeue PR #2', () => {
  const fix = createGitFixture()
  try {
    // PR 1 edits base.txt line 1
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'base.txt'), 'L1-feat\nL2\nL3\nL4\nL5\nL6\nL7\n')
    git(fix.workDir, ['commit', '-am', 'feat-1 edits L1', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead1 = fix.headOf('feat-1')

    // PR 2 branches from initial main on unrelated file
    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'pr2.txt'), 'pr2\n')
    git(fix.workDir, ['add', 'pr2.txt'])
    git(fix.workDir, ['commit', '-m', 'pr2', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])
    const oldHead2 = fix.headOf('feat-2')

    // main also edits base.txt line 1 -> conflict with PR 1, clean for PR 2
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'base.txt'), 'L1-main\nL2\nL3\nL4\nL5\nL6\nL7\n')
    git(fix.workDir, ['commit', '-am', 'main edits L1', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])

    const nowIso = new Date().toISOString()

    // 1) First dequeue: PR 1 hits rebase conflict -> aborts, does NOT push, disarms --auto,
    //    KEEPS processing + ready + preparing, NO action-required, posts conflict comment with files,
    //    and does NOT dequeue PR 2!
    const first = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: oldHead1,
            labels: [{ name: READY }, { name: PREPARING }],
            autoMergeRequest: { enabledBy: 'human' },
            committedDate: nowIso,
            timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T00:00:00Z' }],
          }),
          pr(2, {
            headRefName: 'feat-2',
            headRefOid: oldHead2,
            labels: [{ name: READY }, { name: PREPARING }],
            timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T01:00:00Z' }],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false' },
    )
    assertOk(first, /Keeping transaction lock.*for in-place conflict resolution/)
    assert.equal(fix.headOf('feat-1'), oldHead1)
    assert.equal(first.scenario.prs?.[0]?.state, 'OPEN')
    assert.ok(labelsOf(first.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(first.scenario, 1).includes(READY))
    assert.ok(labelsOf(first.scenario, 1).includes(PREPARING))
    assert.ok(!labelsOf(first.scenario, 1).includes(ACTION_REQUIRED))
    assert.deepEqual(first.scenario.mergeOps, [{ pr: 1, args: ['1', '--disable-auto'] }])
    assert.equal(first.scenario.comments?.length, 1)
    assert.match(
      first.scenario.comments?.[0]?.body || '',
      new RegExp(`^<!-- merge-queue:conflict head=${oldHead1} -->`),
    )
    assert.match(first.scenario.comments?.[0]?.body || '', /- `base\.txt`/)
    assert.ok(!labelsOf(first.scenario, 2).includes(PROCESSING))
    assert.equal(fix.headOf('feat-2'), oldHead2)

    // 2) Re-running dequeue at the same conflicting head MUST deduplicate comment, keep lock, and NOT dequeue PR 2
    const second = run('dequeue', first.scenario)
    assertOk(second, /Conflict comment already posted for PR #1.*skipping duplicate comment/)
    assert.equal(second.scenario.comments?.length, 1)
    assert.ok(labelsOf(second.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(second.scenario, 1).includes(READY))
    assert.ok(labelsOf(second.scenario, 1).includes(PREPARING))
    assert.ok(!labelsOf(second.scenario, 1).includes(ACTION_REQUIRED))
    assert.ok(!labelsOf(second.scenario, 2).includes(PROCESSING))

    // 3) Watchdog on truly conflicting DIRTY preparing PR within lease timeout runs git rebase,
    //    deduplicates the conflict comment, keeps lock, and does NOT dequeue PR 2
    const dirtyScenario: FakeScenario = {
      ...second.scenario,
      prs: second.scenario.prs?.map((item) =>
        item.number === 1
          ? {
              ...item,
              mergeable: 'CONFLICTING',
              mergeStateStatus: 'DIRTY',
              committedDate: nowIso,
              timeline: [{ event: 'labeled', label: { name: PROCESSING }, created_at: nowIso }],
            }
          : item,
      ),
    }
    const third = run('watchdog', dirtyScenario)
    assertOk(third, /Conflict comment already posted for PR #1.*skipping duplicate comment/)
    assert.match(third.stdout, /under the 90m transaction lease timeout/)
    assert.equal(third.scenario.comments?.length, 1)
    assert.ok(labelsOf(third.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(third.scenario, 1).includes(READY))
    assert.ok(labelsOf(third.scenario, 1).includes(PREPARING))
    assert.ok(!labelsOf(third.scenario, 1).includes(ACTION_REQUIRED))
    assert.ok(!labelsOf(third.scenario, 2).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('preparing: already-ancestor PR with stale GitHub CONFLICTING/DIRTY does not stamp false conflict marker or evict (returns waiting holding lock)', () => {
  const fix = createGitFixture()
  try {
    // PR 1 is ALREADY rebased onto latest main (origin/main is an ancestor of feat-1)
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'feat1.txt'), 'resolved\n')
    git(fix.workDir, ['add', 'feat1.txt'])
    git(fix.workDir, ['commit', '-m', 'feat1 already on main', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const head1 = fix.headOf('feat-1')

    // PR 2 is queued behind PR 1
    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'pr2.txt'), 'pr2\n')
    git(fix.workDir, ['add', 'pr2.txt'])
    git(fix.workDir, ['commit', '-m', 'pr2', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])
    const head2 = fix.headOf('feat-2')

    const nowIso = new Date().toISOString()

    // Case A: watchdog sees stale GitHub CONFLICTING/DIRTY on already-ancestor preparing PR
    const watchdogStaleDirty = run('watchdog', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: head1,
          labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          mergeable: 'CONFLICTING',
          mergeStateStatus: 'DIRTY',
          committedDate: nowIso,
          timeline: [{ event: 'labeled', label: { name: PROCESSING }, created_at: nowIso }],
        }),
        pr(2, {
          headRefName: 'feat-2',
          headRefOid: head2,
          labels: [{ name: READY }, { name: PREPARING }],
        }),
      ],
    })
    assertOk(watchdogStaleDirty, /treating GitHub mergeable=CONFLICTING\/mergeStateStatus=DIRTY as stale cache/)
    assert.match(watchdogStaleDirty.stdout, /under the 90m transaction lease timeout/)
    assert.equal(watchdogStaleDirty.scenario.comments, undefined)
    assert.ok(labelsOf(watchdogStaleDirty.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(watchdogStaleDirty.scenario, 1).includes(READY))
    assert.ok(labelsOf(watchdogStaleDirty.scenario, 1).includes(PREPARING))
    assert.ok(!labelsOf(watchdogStaleDirty.scenario, 1).includes(ACTION_REQUIRED))
    assert.ok(!labelsOf(watchdogStaleDirty.scenario, 2).includes(PROCESSING))

    // Case B: check-completion sees stale GitHub CONFLICTING/DIRTY on already-ancestor preparing PR
    const checkStaleDirty = run('check-completion', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: head1,
          labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          mergeable: 'CONFLICTING',
          mergeStateStatus: 'DIRTY',
        }),
        pr(2, {
          headRefName: 'feat-2',
          headRefOid: head2,
          labels: [{ name: READY }, { name: PREPARING }],
        }),
      ],
    })
    assertOk(checkStaleDirty, /treating GitHub mergeable=CONFLICTING\/mergeStateStatus=DIRTY as stale cache/)
    assert.equal(checkStaleDirty.scenario.comments, undefined)
    assert.ok(labelsOf(checkStaleDirty.scenario, 1).includes(PROCESSING))
    assert.ok(!labelsOf(checkStaleDirty.scenario, 1).includes(ACTION_REQUIRED))
    assert.ok(!labelsOf(checkStaleDirty.scenario, 2).includes(PROCESSING))

    // Case C: dequeue sees stale GitHub UNKNOWN->CONFLICTING / DIRTY on already-ancestor preparing PR
    const dequeueStaleDirty = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: head1,
          labels: [{ name: READY }, { name: PREPARING }],
          mergeable: 'UNKNOWN',
          mergeableSequence: ['CONFLICTING'],
          mergeStateStatus: 'DIRTY',
          timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T00:00:00Z' }],
        }),
        pr(2, {
          headRefName: 'feat-2',
          headRefOid: head2,
          labels: [{ name: READY }, { name: PREPARING }],
          timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T01:00:00Z' }],
        }),
      ],
    })
    assertOk(dequeueStaleDirty, /already up to date with main.*stale cache|Holding transaction lock/)
    assert.equal(dequeueStaleDirty.scenario.comments, undefined)
    assert.ok(labelsOf(dequeueStaleDirty.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(dequeueStaleDirty.scenario, 1).includes(READY))
    assert.ok(labelsOf(dequeueStaleDirty.scenario, 1).includes(PREPARING))
    assert.ok(!labelsOf(dequeueStaleDirty.scenario, 1).includes(ACTION_REQUIRED))
    assert.ok(!labelsOf(dequeueStaleDirty.scenario, 2).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('preparing: in-lock force-push newHead + removing preparing merges PR #1 with zero second rebase and chains dequeue to PR #2', () => {
  const fix = createGitFixture()
  try {
    // PR 1 edits base.txt line 1
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'base.txt'), 'L1-feat\nL2\nL3\nL4\nL5\nL6\nL7\n')
    git(fix.workDir, ['commit', '-am', 'feat-1 edits L1', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead1 = fix.headOf('feat-1')

    // PR 2 branches from initial main on unrelated file (will require auto-rebase on dequeue)
    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'pr2.txt'), 'pr2\n')
    git(fix.workDir, ['add', 'pr2.txt'])
    git(fix.workDir, ['commit', '-m', 'pr2', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])
    const oldHead2 = fix.headOf('feat-2')

    // main also edits base.txt line 1 -> conflict with PR 1
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'base.txt'), 'L1-main\nL2\nL3\nL4\nL5\nL6\nL7\n')
    git(fix.workDir, ['commit', '-am', 'main edits L1', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])
    const mainHead = fix.headOf('main')

    // 1) PR 1 acquires lock and hits conflict -> keeps lock with conflict comment on oldHead1
    const conflicted = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: oldHead1,
          labels: [{ name: READY }, { name: PREPARING }],
          timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T00:00:00Z' }],
        }),
        pr(2, {
          headRefName: 'feat-2',
          headRefOid: oldHead2,
          labels: [{ name: READY }, { name: PREPARING }],
          timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T01:00:00Z' }],
        }),
      ],
    })
    assertOk(conflicted, /Keeping transaction lock/)
    assert.ok(labelsOf(conflicted.scenario, 1).includes(PROCESSING))
    assert.ok(!labelsOf(conflicted.scenario, 2).includes(PROCESSING))

    // 2) Author resolves conflict in-lock against main and force-pushes newHead1
    git(fix.workDir, ['checkout', 'feat-1', '--quiet'])
    git(fix.workDir, ['reset', '--hard', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'base.txt'), 'L1-main-and-feat\nL2\nL3\nL4\nL5\nL6\nL7\n')
    git(fix.workDir, ['commit', '-am', 'feat-1 resolved on main', '--quiet'])
    git(fix.workDir, ['push', '--force', 'origin', 'feat-1', '--quiet'])
    const newHead1 = fix.headOf('feat-1')
    assert.notEqual(newHead1, oldHead1)

    // 3) synchronize keeps lock while preparing is present
    const syncRes = run(
      'cleanup',
      {
        gitBareRepo: fix.bareDir,
        comments: conflicted.scenario.comments,
        prs: conflicted.scenario.prs?.map((item) =>
          item.number === 1 ? { ...item, headRefOid: newHead1 } : item,
        ),
      },
      { MQ_EVENT_PR_NUMBER: '1', MQ_EVENT_ACTION: 'synchronize' },
    )
    assertOk(syncRes, /Synchronize on preparing PR #1.*keeping transaction lock/)
    assert.ok(labelsOf(syncRes.scenario, 1).includes(PROCESSING))

    // 4) Removing preparing commits PR 1 with ZERO second rebase and chains dequeue + auto-rebase to PR 2
    const commitRes = run('dequeue', {
      gitBareRepo: fix.bareDir,
      comments: conflicted.scenario.comments,
      enableMergeError: 'GraphQL: Pull request is in clean status (enablePullRequestAutoMerge)',
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: newHead1,
          labels: [{ name: READY }, { name: PROCESSING }], // preparing removed -> commit!
          rollupNodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }],
        }),
        pr(2, {
          headRefName: 'feat-2',
          headRefOid: oldHead2,
          labels: [{ name: READY }, { name: PREPARING }],
        }),
      ],
    })
    assertOk(commitRes, /PR #1 is already up to date with main \(skipping rebase\)/)
    assert.equal(fix.headOf('feat-1'), newHead1) // ZERO second rebase!
    assert.equal(commitRes.scenario.prs?.[0]?.state, 'MERGED')
    assert.ok(
      commitRes.scenario.mergeOps?.some(
        (op) => op.pr === 1 && op.args.includes('--match-head-commit') && op.args.includes(newHead1),
      ),
    )
    assert.ok(!labelsOf(commitRes.scenario, 1).includes(PROCESSING))

    // PR 2 was immediately dequeued and auto-rebased onto main in preparing mode
    assert.equal(commitRes.scenario.prs?.[1]?.state, 'OPEN')
    assert.ok(labelsOf(commitRes.scenario, 2).includes(PROCESSING))
    assert.ok(labelsOf(commitRes.scenario, 2).includes(READY))
    assert.ok(labelsOf(commitRes.scenario, 2).includes(PREPARING))
    const newHead2 = fix.headOf('feat-2')
    assert.notEqual(newHead2, oldHead2)
    assert.deepEqual(git(fix.bareDir, ['rev-list', '--parents', '-n', '1', newHead2]).split(' ').slice(1), [mainHead])
  } finally {
    fix.cleanup()
  }
})

test('preparing: watchdog honors <!-- merge-queue:keepalive --> timestamp (active keeps lock; expired evicts stale-transaction and dequeues PR #2)', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'pr2.txt'), 'pr2\n')
    git(fix.workDir, ['add', 'pr2.txt'])
    git(fix.workDir, ['commit', '-m', 'pr2', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])
    const head2 = fix.headOf('feat-2')

    const nowIso = new Date().toISOString()
    const oldIso = '2020-01-01T00:00:00Z'
    const expiredKeepaliveIso = '2020-01-02T00:00:00Z'
    const head1 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

    // 1) Active keepalive comment (< STALE_AFTER_MINUTES) renews lease even when processing label and head commit are old
    const activeKeepalive = run('watchdog', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefOid: head1,
          labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          committedDate: oldIso,
          timeline: [{ event: 'labeled', label: { name: PROCESSING }, created_at: oldIso }],
          comments: [{ body: '<!-- merge-queue:keepalive -->\nExtending lease before multi-repo commit.', createdAt: nowIso }],
        }),
        pr(2, {
          headRefName: 'feat-2',
          headRefOid: head2,
          labels: [{ name: READY }, { name: PREPARING }],
        }),
      ],
    })
    assertOk(activeKeepalive, /under the 90m transaction lease timeout/)
    assert.ok(labelsOf(activeKeepalive.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(activeKeepalive.scenario, 1).includes(READY))
    assert.ok(labelsOf(activeKeepalive.scenario, 1).includes(PREPARING))
    assert.ok(!labelsOf(activeKeepalive.scenario, 1).includes(ACTION_REQUIRED))
    assert.equal(activeKeepalive.scenario.comments, undefined)
    assert.ok(!labelsOf(activeKeepalive.scenario, 2).includes(PROCESSING))

    // 2) Expired keepalive (>= STALE_AFTER_MINUTES) + recent non-keepalive comment -> evicts stale-transaction and dequeues PR #2
    const expiredKeepalive = run('watchdog', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefOid: head1,
          labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          committedDate: oldIso,
          timeline: [{ event: 'labeled', label: { name: PROCESSING }, created_at: oldIso }],
          comments: [
            { body: '<!-- merge-queue:keepalive -->', createdAt: expiredKeepaliveIso },
            { body: 'unrelated human comment must not renew lease', createdAt: nowIso },
          ],
        }),
        pr(2, {
          headRefName: 'feat-2',
          headRefOid: head2,
          labels: [{ name: READY }, { name: PREPARING }],
        }),
      ],
    })
    assertOk(expiredKeepalive, /Transaction lease timed out/)
    assert.ok(!labelsOf(expiredKeepalive.scenario, 1).includes(PROCESSING))
    assert.ok(!labelsOf(expiredKeepalive.scenario, 1).includes(READY))
    assert.ok(labelsOf(expiredKeepalive.scenario, 1).includes(ACTION_REQUIRED))
    assert.match(
      expiredKeepalive.scenario.comments?.[0]?.body || '',
      new RegExp(`^<!-- merge-queue:evicted head=${head1} reason=stale-transaction -->`),
    )
    assert.ok(labelsOf(expiredKeepalive.scenario, 2).includes(PROCESSING))

    // 3) Comment fetch failure degrades gracefully to processing_label / committedDate without crashing
    const commentErrFallback = run('watchdog', {
      prs: [
        pr(1, {
          headRefOid: head1,
          labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          committedDate: nowIso,
          timeline: [{ event: 'labeled', label: { name: PROCESSING }, created_at: oldIso }],
          commentsError: '502 Bad Gateway',
        }),
      ],
    })
    assertOk(commentErrFallback, /Warning: could not read recent comments/)
    assert.match(commentErrFallback.stdout, /under the 90m transaction lease timeout/)
    assert.ok(labelsOf(commentErrFallback.scenario, 1).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('preparing -> commit (preparing_label removed): enforces u0 guard on rebase, merges PR #1, and auto-dequeues/rebases PR #2', () => {
  const fix = createGitFixture()
  try {
    // Part A: If main moved with u0 divergence before commit, commit path enforces u0 guard and evicts PR 1, advancing to PR 2!
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-shared\n')
    git(fix.workDir, ['commit', '-am', 'shared', '--quiet'])
    writeFileSync(join(fix.workDir, 'unique.txt'), 'unique\n')
    git(fix.workDir, ['add', 'unique.txt'])
    git(fix.workDir, ['commit', '-m', 'unique', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const head1 = fix.headOf('feat-1')

    // PR 2 branched from old main so dequeue must rebase it onto latest main
    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'pr2.txt'), 'pr2\n')
    git(fix.workDir, ['add', 'pr2.txt'])
    git(fix.workDir, ['commit', '-m', 'pr2', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])
    const oldHead2 = fix.headOf('feat-2')

    // main absorbs other-shared
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-shared\n')
    git(fix.workDir, ['commit', '-am', 'main absorbs shared', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])
    const mainHead = fix.headOf('main')

    // PR 1 had preparing_label removed (now has READY + PROCESSING only) -> u0 guard fires!
    const u0Evict = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, { headRefName: 'feat-1', headRefOid: head1, labels: [{ name: READY }, { name: PROCESSING }] }),
        pr(2, {
          headRefName: 'feat-2',
          headRefOid: oldHead2,
          labels: [{ name: READY }, { name: PREPARING }],
        }),
      ],
    })
    assertOk(u0Evict, /changed zero-context patch-id/)
    assert.deepEqual(labelsOf(u0Evict.scenario, 1), [ACTION_REQUIRED])
    // PR 2 (preparing) was immediately dequeued and auto-rebased onto main without merging!
    assert.ok(labelsOf(u0Evict.scenario, 2).includes(PROCESSING))
    assert.ok(labelsOf(u0Evict.scenario, 2).includes(PREPARING))
    assert.equal(u0Evict.scenario.prs?.[1]?.state, 'OPEN')
    const newHead2 = fix.headOf('feat-2')
    assert.notEqual(newHead2, oldHead2)
    assert.deepEqual(git(fix.bareDir, ['rev-list', '--parents', '-n', '1', newHead2]).split(' ').slice(1), [mainHead])

    // Part B: Clean commit (up to date, preparing removed) merges PR 2 and immediately dequeues & rebases PR 3 (preparing)
    git(fix.workDir, ['checkout', '-b', 'feat-3', `${mainHead}~1`, '--quiet'])
    writeFileSync(join(fix.workDir, 'pr3.txt'), 'pr3\n')
    git(fix.workDir, ['add', 'pr3.txt'])
    git(fix.workDir, ['commit', '-m', 'pr3', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-3', '--quiet'])
    const oldHead3 = fix.headOf('feat-3')

    const commitRes = run('dequeue', {
      gitBareRepo: fix.bareDir,
      enableMergeError: 'GraphQL: Pull request is in clean status (enablePullRequestAutoMerge)',
      prs: [
        pr(2, {
          headRefName: 'feat-2',
          headRefOid: newHead2,
          labels: [{ name: READY }, { name: PROCESSING }], // preparing removed -> COMMIT!
          rollupNodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }],
        }),
        pr(3, {
          headRefName: 'feat-3',
          headRefOid: oldHead3,
          labels: [{ name: READY }, { name: PREPARING }],
        }),
      ],
    })
    assertOk(commitRes, /Rebased preparing PR #3 onto main.*Holding transaction lock/)
    assert.equal(commitRes.scenario.prs?.[0]?.state, 'MERGED')
    assert.ok(!labelsOf(commitRes.scenario, 2).includes(PROCESSING))
    assert.equal(commitRes.scenario.prs?.[1]?.state, 'OPEN')
    assert.ok(labelsOf(commitRes.scenario, 3).includes(PROCESSING))
    assert.ok(labelsOf(commitRes.scenario, 3).includes(PREPARING))
    const newHead3 = fix.headOf('feat-3')
    assert.notEqual(newHead3, oldHead3)
    assert.deepEqual(git(fix.bareDir, ['rev-list', '--parents', '-n', '1', newHead3]).split(' ').slice(1), [mainHead])
  } finally {
    fix.cleanup()
  }
})

test('preparing: rollback via ready-unlabeled, closed, and watchdog stale-transaction releases lock and dequeues PR #2', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'pr2.txt'), 'pr2\n')
    git(fix.workDir, ['add', 'pr2.txt'])
    git(fix.workDir, ['commit', '-m', 'pr2', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-2', '--quiet'])
    const oldHead2 = fix.headOf('feat-2')

    // main advances so dequeuing PR 2 verifies auto-rebase on handoff
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'advance-main\n')
    git(fix.workDir, ['commit', '-am', 'advance main', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])
    const mainHead = fix.headOf('main')

    // 1) Rollback via ready_label removed -> disarms auto-merge, removes processing, dequeues & rebases PR 2
    const unreadyRollback = run(
      'cleanup',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, {
            labels: [{ name: PROCESSING }, { name: PREPARING }], // ready removed
            autoMergeRequest: { enabledBy: 'queue' },
          }),
          pr(2, {
            headRefName: 'feat-2',
            headRefOid: oldHead2,
            labels: [{ name: READY }, { name: PREPARING }],
          }),
        ],
      },
      { MQ_EVENT_PR_NUMBER: '1', MQ_EVENT_ACTION: 'unlabeled' },
    )
    assertOk(unreadyRollback, /Rebased preparing PR #2 onto main/)
    assert.ok(!labelsOf(unreadyRollback.scenario, 1).includes(PROCESSING))
    assert.ok(unreadyRollback.scenario.mergeOps?.some((op) => op.pr === 1 && op.args.includes('--disable-auto')))
    assert.ok(labelsOf(unreadyRollback.scenario, 2).includes(PROCESSING))
    assert.equal(unreadyRollback.scenario.prs?.[1]?.state, 'OPEN')
    assert.deepEqual(
      git(fix.bareDir, ['rev-list', '--parents', '-n', '1', fix.headOf('feat-2')]).split(' ').slice(1),
      [mainHead],
    )

    // 2) Rollback via closed -> removes processing and dequeues PR 2
    const closedRollback = run(
      'cleanup',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, { state: 'CLOSED', labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }] }),
          pr(2, {
            headRefName: 'feat-2',
            headRefOid: fix.headOf('feat-2'),
            labels: [{ name: READY }, { name: PREPARING }],
          }),
        ],
      },
      { MQ_EVENT_PR_NUMBER: '1', MQ_EVENT_ACTION: 'closed' },
    )
    assertOk(closedRollback, /closed\/merged/)
    assert.ok(!labelsOf(closedRollback.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(closedRollback.scenario, 2).includes(PROCESSING))

    // 3) Watchdog active preparing PR (recent committedDate, old processing_label) -> NOT evicted!
    const nowIso = new Date().toISOString()
    const oldIso = '2020-01-01T00:00:00Z'
    const activeWatchdog = run('watchdog', {
      prs: [
        pr(1, {
          labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          committedDate: nowIso,
          timeline: [{ event: 'labeled', label: { name: PROCESSING }, created_at: oldIso }],
        }),
      ],
    })
    assertOk(activeWatchdog, /under the 90m transaction lease timeout/)
    assert.ok(labelsOf(activeWatchdog.scenario, 1).includes(PROCESSING))
    assert.equal(activeWatchdog.scenario.comments, undefined)

    // 4) Watchdog stale preparing PR (>= stale_after_minutes) -> evicts with reason=stale-transaction and dequeues PR 2!
    const head1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const staleWatchdog = run('watchdog', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefOid: head1,
          labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          committedDate: oldIso,
          timeline: [{ event: 'labeled', label: { name: PROCESSING }, created_at: oldIso }],
          // Even if a check is pending, preparing timeout MUST evict (never soft-requeue)!
          rollupNodes: [{ __typename: 'CheckRun', name: 'slow-ci', status: 'IN_PROGRESS', conclusion: null }],
        }),
        pr(2, {
          headRefName: 'feat-2',
          headRefOid: fix.headOf('feat-2'),
          labels: [{ name: READY }, { name: PREPARING }],
        }),
      ],
    })
    assertOk(staleWatchdog, /Transaction lease timed out/)
    assert.ok(!labelsOf(staleWatchdog.scenario, 1).includes(PROCESSING))
    assert.ok(!labelsOf(staleWatchdog.scenario, 1).includes(READY))
    assert.ok(labelsOf(staleWatchdog.scenario, 1).includes(ACTION_REQUIRED))
    assert.match(
      staleWatchdog.scenario.comments?.[0]?.body || '',
      new RegExp(`^<!-- merge-queue:evicted head=${head1} reason=stale-transaction -->`),
    )
    assert.ok(labelsOf(staleWatchdog.scenario, 2).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('plain PR without preparing_label auto-commits identically to existing behavior', () => {
  const fix = createGitFixture()
  try {
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'plain.txt'), 'plain\n')
    git(fix.workDir, ['add', 'plain.txt'])
    git(fix.workDir, ['commit', '-m', 'plain', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead = fix.headOf('feat-1')

    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'main-advance\n')
    git(fix.workDir, ['commit', '-am', 'main advance', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])

    const res = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [pr(1, { headRefName: 'feat-1', headRefOid: oldHead, labels: [{ name: READY }] })],
    })
    assertOk(res, /Rebased PR #1 onto main/)
    assert.ok(labelsOf(res.scenario, 1).includes(PROCESSING))
    assert.deepEqual(res.scenario.mergeOps, [{ pr: 1, args: ['1', '--auto', '--squash'] }])
  } finally {
    fix.cleanup()
  }
})

// ---- express priority preemption (priority_label) & #192 TOCTOU u0 guard ----

test('express sync preemption (require_checks=false): bug+ready merges in place without releasing preparing lock, and immediately rebases inFlight onto new main', () => {
  const fix = createGitFixture()
  try {
    // PR 1 (preparing in-flight) edits feat1.txt from initial main
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'feat1.txt'), 'feat1-content\n')
    git(fix.workDir, ['add', 'feat1.txt'])
    git(fix.workDir, ['commit', '-m', 'feat1', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead1 = fix.headOf('feat-1')

    // PR 2 (express bug) edits bugfix.txt from initial main
    git(fix.workDir, ['checkout', '-b', 'bug-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'bugfix.txt'), 'bug-fixed\n')
    git(fix.workDir, ['add', 'bugfix.txt'])
    git(fix.workDir, ['commit', '-m', 'fix critical bug', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'bug-2', '--quiet'])
    const oldBugHead = fix.headOf('bug-2')

    // Advance main on unrelated file so bug-2 MUST rebase + pass u0 verification before merging
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-advance\n')
    git(fix.workDir, ['commit', '-am', 'advance main', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])
    const mainBefore = fix.headOf('main')

    const res = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        advanceBaseOnMerge: true,
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: oldHead1,
            labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          }),
          pr(2, {
            headRefName: 'bug-2',
            headRefOid: oldBugHead,
            labels: [{ name: READY }, { name: PRIORITY }],
            rollupNodes: [],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false' },
    )
    assertOk(res, /Directly merged express PR #2/)
    assert.match(res.stdout, /Rebased preparing PR #1 onto main.*Holding transaction lock/)

    // Bug PR #2 rebased onto mainBefore, pushed, merged with --match-head-commit, and had ready/processing cleaned up
    const newBugHead = fix.headOf('bug-2')
    assert.notEqual(newBugHead, oldBugHead)
    assert.deepEqual(git(fix.bareDir, ['rev-list', '--parents', '-n', '1', newBugHead]).split(' ').slice(1), [
      mainBefore,
    ])
    assert.equal(res.scenario.prs?.[1]?.state, 'MERGED')
    assert.ok(!labelsOf(res.scenario, 2).includes(READY))
    assert.ok(!labelsOf(res.scenario, 2).includes(PROCESSING))
    assert.deepEqual(res.scenario.mergeOps, [
      { pr: 2, args: ['2', '--squash', '--delete-branch', '--match-head-commit', newBugHead] },
    ])

    // main advanced with bug-2's fix, and PR #1 was immediately rebased onto the NEW main containing bugfix.txt!
    const mainAfter = fix.headOf('main')
    assert.notEqual(mainAfter, mainBefore)
    const newHead1 = fix.headOf('feat-1')
    assert.notEqual(newHead1, oldHead1)
    assert.deepEqual(git(fix.bareDir, ['rev-list', '--parents', '-n', '1', newHead1]).split(' ').slice(1), [mainAfter])
    assert.equal(git(fix.bareDir, ['show', `${newHead1}:bugfix.txt`]), 'bug-fixed')

    // PR #1 kept processing + ready + preparing the entire time (ZERO DELETE processing calls on PR #1!)
    assert.equal(res.scenario.prs?.[0]?.state, 'OPEN')
    assert.ok(labelsOf(res.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(res.scenario, 1).includes(READY))
    assert.ok(labelsOf(res.scenario, 1).includes(PREPARING))
    const deletedProcessingOnPr1 = res.calls.some(
      (call) =>
        call[0] === 'api' &&
        call.includes('DELETE') &&
        call.some((arg) => arg.includes(`/issues/1/labels/${encodeURIComponent(PROCESSING)}`)),
    )
    assert.equal(deletedProcessingOnPr1, false)

    // Path 1 also applies under require_checks=true when express PR is ALREADY up-to-date and all checks are green!
    git(fix.workDir, ['checkout', '-b', 'bug-3', 'main', '--quiet'])
    git(fix.workDir, ['pull', '--ff-only', 'origin', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'bugfix3.txt'), 'bug3-fixed\n')
    git(fix.workDir, ['add', 'bugfix3.txt'])
    git(fix.workDir, ['commit', '-m', 'bug3', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'bug-3', '--quiet'])
    const bug3Head = fix.headOf('bug-3')

    const greenSyncRes = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        advanceBaseOnMerge: true,
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: newHead1,
            labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          }),
          pr(3, {
            headRefName: 'bug-3',
            headRefOid: bug3Head,
            labels: [{ name: READY }, { name: PRIORITY }],
            rollupNodes: [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'true' },
    )
    assertOk(greenSyncRes, /synchronously preempting preparing PR #1 without releasing its lock/)
    assert.equal(greenSyncRes.scenario.prs?.[1]?.state, 'MERGED')
    assert.ok(!labelsOf(greenSyncRes.scenario, 3).includes(READY))
    assert.ok(labelsOf(greenSyncRes.scenario, 1).includes(PROCESSING))
    const mainAfterBug3 = fix.headOf('main')
    assert.deepEqual(git(fix.bareDir, ['rev-list', '--parents', '-n', '1', fix.headOf('feat-1')]).split(' ').slice(1), [
      mainAfterBug3,
    ])
  } finally {
    fix.cleanup()
  }
})

test('express preemption: bug PR rebase conflict or u0 divergence evicts ONLY bug PR without disturbing preparing inFlight lock', () => {
  const fix = createGitFixture()
  try {
    // PR 1 holds preparing lock on unrelated file
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'feat1.txt'), 'feat1\n')
    git(fix.workDir, ['add', 'feat1.txt'])
    git(fix.workDir, ['commit', '-m', 'feat1', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const head1 = fix.headOf('feat-1')

    // PR 2 (bug) conflicts with main on base.txt line 1
    git(fix.workDir, ['checkout', '-b', 'bug-conflict', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'base.txt'), 'L1-bug\nL2\nL3\nL4\nL5\nL6\nL7\n')
    git(fix.workDir, ['commit', '-am', 'bug edits L1', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'bug-conflict', '--quiet'])
    const oldConflictHead = fix.headOf('bug-conflict')

    // PR 3 (bug) changes other.txt + bug3.txt; main absorbs other.txt -> u0 diverges on rebase
    git(fix.workDir, ['checkout', '-b', 'bug-u0', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-shared\n')
    git(fix.workDir, ['commit', '-am', 'shared change', '--quiet'])
    writeFileSync(join(fix.workDir, 'bug3.txt'), 'bug3-unique\n')
    git(fix.workDir, ['add', 'bug3.txt'])
    git(fix.workDir, ['commit', '-m', 'bug3 unique', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'bug-u0', '--quiet'])
    const oldU0Head = fix.headOf('bug-u0')

    // main edits base.txt L1 AND absorbs other-shared
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'base.txt'), 'L1-main\nL2\nL3\nL4\nL5\nL6\nL7\n')
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-shared\n')
    git(fix.workDir, ['commit', '-am', 'main conflict + shared', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])
    const mainHead = fix.headOf('main')

    // Run dequeue under require_checks=false: BOTH bug PRs evicted (conflict + patch_changed),
    // neither pushed, PR #1 keeps lock and rebases onto main cleanly!
    const res = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: head1,
            labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          }),
          pr(2, {
            headRefName: 'bug-conflict',
            headRefOid: oldConflictHead,
            labels: [{ name: READY }, { name: PRIORITY }],
            timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T01:00:00Z' }],
          }),
          pr(3, {
            headRefName: 'bug-u0',
            headRefOid: oldU0Head,
            labels: [{ name: READY }, { name: PRIORITY }],
            timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T02:00:00Z' }],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false', MQ_VERIFY_PATCH_ID: 'true' },
    )
    assertOk(res, /Evicting PR #2 \(conflict\)/)
    assert.match(res.stdout, /Evicting PR #3 \(patch_changed\)/)
    assert.equal(fix.headOf('bug-conflict'), oldConflictHead)
    assert.equal(fix.headOf('bug-u0'), oldU0Head)
    assert.deepEqual(labelsOf(res.scenario, 2), [PRIORITY, ACTION_REQUIRED])
    assert.deepEqual(labelsOf(res.scenario, 3), [PRIORITY, ACTION_REQUIRED])
    assert.match(
      res.scenario.comments?.find((c) => c.pr === 2)?.body || '',
      new RegExp(`^<!-- merge-queue:evicted head=${oldConflictHead} reason=conflict -->`),
    )
    assert.match(
      res.scenario.comments?.find((c) => c.pr === 3)?.body || '',
      new RegExp(`^<!-- merge-queue:evicted head=${oldU0Head} reason=patch_changed -->`),
    )

    // PR #1 was NEVER evicted or stripped of processing, and was rebased cleanly onto mainHead
    assert.equal(res.scenario.prs?.[0]?.state, 'OPEN')
    assert.ok(labelsOf(res.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(res.scenario, 1).includes(READY))
    assert.ok(labelsOf(res.scenario, 1).includes(PREPARING))
    assert.ok(!labelsOf(res.scenario, 1).includes(ACTION_REQUIRED))
    assert.equal(res.scenario.comments?.some((c) => c.pr === 1), false)
    assert.deepEqual(git(fix.bareDir, ['rev-list', '--parents', '-n', '1', fix.headOf('feat-1')]).split(' ').slice(1), [
      mainHead,
    ])
    const deletedProcessingOnPr1 = res.calls.some(
      (call) =>
        call[0] === 'api' &&
        call.includes('DELETE') &&
        call.some((arg) => arg.includes(`/issues/1/labels/${encodeURIComponent(PROCESSING)}`)),
    )
    assert.equal(deletedProcessingOnPr1, false)
  } finally {
    fix.cleanup()
  }
})

test('priority ordering: multiple bug PRs merge before normal ready PRs strictly by readySince order', () => {
  const fix = createGitFixture()
  try {
    for (const [n, branch, file] of [
      [1, 'feat-1', 'normal1.txt'],
      [2, 'bug-2', 'bug2.txt'],
      [3, 'bug-3', 'bug3.txt'],
    ] as const) {
      git(fix.workDir, ['checkout', '-b', branch, 'main', '--quiet'])
      writeFileSync(join(fix.workDir, file), `${branch}\n`)
      git(fix.workDir, ['add', file])
      git(fix.workDir, ['commit', '-m', branch, '--quiet'])
      git(fix.workDir, ['push', '-u', 'origin', branch, '--quiet'])
    }

    const res = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        advanceBaseOnMerge: true,
        prs: [
          // PR 1: normal Tier-2 with EARLIEST readySince (01:00) -> MUST merge LAST
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: fix.headOf('feat-1'),
            labels: [{ name: READY }],
            timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T01:00:00Z' }],
            rollupNodes: [],
          }),
          // PR 2: Tier-0 bug with readySince 03:00 -> MUST merge SECOND
          pr(2, {
            headRefName: 'bug-2',
            headRefOid: fix.headOf('bug-2'),
            labels: [{ name: READY }, { name: PRIORITY }],
            timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T03:00:00Z' }],
            rollupNodes: [],
          }),
          // PR 3: Tier-0 bug with readySince 02:00 -> MUST merge FIRST
          pr(3, {
            headRefName: 'bug-3',
            headRefOid: fix.headOf('bug-3'),
            labels: [{ name: READY }, { name: PRIORITY }],
            timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T02:00:00Z' }],
            rollupNodes: [],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false' },
    )
    assertOk(res, /FIFO queue order: #3, #2, #1/)
    assert.deepEqual(
      res.scenario.mergeOps?.map((op) => op.pr),
      [3, 2, 1],
    )
    assert.equal(res.scenario.prs?.[0]?.state, 'MERGED')
    assert.equal(res.scenario.prs?.[1]?.state, 'MERGED')
    assert.equal(res.scenario.prs?.[2]?.state, 'MERGED')
    // Final main tree has all 3 files linearly applied
    const finalMain = fix.headOf('main')
    assert.equal(git(fix.bareDir, ['show', `${finalMain}:bug3.txt`]), 'bug-3')
    assert.equal(git(fix.bareDir, ['show', `${finalMain}:bug2.txt`]), 'bug-2')
    assert.equal(git(fix.bareDir, ['show', `${finalMain}:normal1.txt`]), 'feat-1')
  } finally {
    fix.cleanup()
  }
})

test('express async preemption (require_checks=true): yields preparing lock to bug PR and restores Tier-1 holder ahead of earlier Tier-2 PR', () => {
  const fix = createGitFixture()
  try {
    // PR 1 (preparing holder), PR 2 (express bug), PR 3 (normal Tier-2 with EARLIER readySince)
    for (const [branch, file] of [
      ['feat-1', 'feat1.txt'],
      ['bug-2', 'bug2.txt'],
      ['feat-3', 'feat3.txt'],
    ] as const) {
      git(fix.workDir, ['checkout', '-b', branch, 'main', '--quiet'])
      writeFileSync(join(fix.workDir, file), `${branch}\n`)
      git(fix.workDir, ['add', file])
      git(fix.workDir, ['commit', '-m', branch, '--quiet'])
      git(fix.workDir, ['push', '-u', 'origin', branch, '--quiet'])
    }
    const oldHead1 = fix.headOf('feat-1')
    const oldBugHead = fix.headOf('bug-2')
    const head3 = fix.headOf('feat-3')

    // Advance main so bug-2 MUST rebase and wait for async checks
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'advance-1\n')
    git(fix.workDir, ['commit', '-am', 'advance main', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])
    const mainBeforeBug = fix.headOf('main')

    // Pass 1: dequeue yields PR #1's processing label (keeping preparing + ready),
    // rebases bug-2 onto main, claims processing on bug-2, and arms auto-merge!
    const yieldRes = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: oldHead1,
            labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
            autoMergeRequest: { enabledBy: 'human' },
            timeline: [
              { event: 'labeled', label: { name: READY }, created_at: '2026-01-01T02:00:00Z' },
              { event: 'labeled', label: { name: PROCESSING }, created_at: '2026-01-01T02:05:00Z' },
            ],
          }),
          pr(2, {
            headRefName: 'bug-2',
            headRefOid: oldBugHead,
            labels: [{ name: READY }, { name: PRIORITY }],
            timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T03:00:00Z' }],
          }),
          pr(3, {
            headRefName: 'feat-3',
            headRefOid: head3,
            labels: [{ name: READY }],
            // EARLIER readySince than PR #1 -> MUST NOT jump ahead of Tier-1 PR #1!
            timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T01:00:00Z' }],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'true' },
    )
    assertOk(yieldRes, /Yielding preparing PR #1 for async checks/)
    assert.ok(!labelsOf(yieldRes.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(yieldRes.scenario, 1).includes(PREPARING))
    assert.ok(labelsOf(yieldRes.scenario, 1).includes(READY))
    assert.ok(labelsOf(yieldRes.scenario, 2).includes(PROCESSING))
    assert.ok(!labelsOf(yieldRes.scenario, 3).includes(PROCESSING))
    const rebasedBugHead = fix.headOf('bug-2')
    assert.notEqual(rebasedBugHead, oldBugHead)
    assert.deepEqual(git(fix.bareDir, ['rev-list', '--parents', '-n', '1', rebasedBugHead]).split(' ').slice(1), [
      mainBeforeBug,
    ])
    assert.deepEqual(yieldRes.scenario.mergeOps, [
      { pr: 1, args: ['1', '--disable-auto'] },
      { pr: 2, args: ['2', '--auto', '--squash'] },
    ])

    // Simulate bug-2 passing CI and merging into main
    git(fix.workDir, ['fetch', 'origin', 'bug-2', '--quiet'])
    git(fix.workDir, ['checkout', 'main', '--quiet'])
    git(fix.workDir, ['merge', '--ff-only', 'FETCH_HEAD', '--quiet'])
    git(fix.workDir, ['push', 'origin', 'main', '--quiet'])
    const mainAfterBug = fix.headOf('main')
    assert.notEqual(mainAfterBug, mainBeforeBug)

    // Pass 2: cleanup on bug-2 closed/merged -> dequeue MUST restore Tier-1 PR #1 ahead of earlier Tier-2 PR #3,
    // and automatically rebase PR #1 onto mainAfterBug!
    const mergedScenario: FakeScenario = {
      ...yieldRes.scenario,
      mergeOps: [],
      prs: yieldRes.scenario.prs?.map((item) => (item.number === 2 ? { ...item, state: 'MERGED' } : item)),
    }
    const restoreRes = run(
      'cleanup',
      mergedScenario,
      { MQ_EVENT_PR_NUMBER: '2', MQ_EVENT_ACTION: 'closed', MQ_REQUIRE_CHECKS: 'true' },
    )
    assertOk(restoreRes, /FIFO queue order: #1, #3/)
    assert.match(restoreRes.stdout, /Rebased preparing PR #1 onto main.*Holding transaction lock/)
    assert.ok(!labelsOf(restoreRes.scenario, 2).includes(PROCESSING))
    assert.ok(labelsOf(restoreRes.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(restoreRes.scenario, 1).includes(PREPARING))
    assert.ok(!labelsOf(restoreRes.scenario, 3).includes(PROCESSING))
    const restoredHead1 = fix.headOf('feat-1')
    assert.notEqual(restoredHead1, oldHead1)
    assert.deepEqual(git(fix.bareDir, ['rev-list', '--parents', '-n', '1', restoredHead1]).split(' ').slice(1), [
      mainAfterBug,
    ])

    // Verify a preparing PR whose PROCESSING timeline is OLDER than its latest READY (e.g., evicted & re-queued)
    // is Tier 2 (NOT Tier 1) and does NOT jump ahead of an earlier Tier-2 PR!
    const reEvictedRes = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: restoredHead1,
          labels: [{ name: READY }, { name: PREPARING }],
          timeline: [
            { event: 'labeled', label: { name: PROCESSING }, created_at: '2026-01-01T00:30:00Z' },
            { event: 'labeled', label: { name: READY }, created_at: '2026-01-01T05:00:00Z' },
          ],
        }),
        pr(3, {
          headRefName: 'feat-3',
          headRefOid: head3,
          labels: [{ name: READY }],
          timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T01:00:00Z' }],
        }),
      ],
    })
    assertOk(reEvictedRes, /FIFO queue order: #3, #1/)
    assert.ok(labelsOf(reEvictedRes.scenario, 3).includes(PROCESSING))
    assert.ok(!labelsOf(reEvictedRes.scenario, 1).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('preparing PR carrying bug label does not self-preempt or jump as Tier 0; empty priority_label disables preemption', () => {
  const fix = createGitFixture()
  try {
    for (const [branch, file] of [
      ['feat-1', 'f1.txt'],
      ['feat-2', 'f2.txt'],
    ] as const) {
      git(fix.workDir, ['checkout', '-b', branch, 'main', '--quiet'])
      writeFileSync(join(fix.workDir, file), `${branch}\n`)
      git(fix.workDir, ['add', file])
      git(fix.workDir, ['commit', '-m', branch, '--quiet'])
      git(fix.workDir, ['push', '-u', 'origin', branch, '--quiet'])
    }
    const head1 = fix.headOf('feat-1')
    const head2 = fix.headOf('feat-2')

    // Part A: In-flight PR #1 carries preparing + bug -> MUST NOT self-preempt or merge even with require_checks=false
    const selfRes = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: head1,
            labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }, { name: PRIORITY }],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false' },
    )
    assertOk(selfRes, /Holding transaction lock without merging/)
    assert.equal(selfRes.scenario.prs?.[0]?.state, 'OPEN')
    assert.equal(selfRes.scenario.mergeOps, undefined)
    assert.ok(labelsOf(selfRes.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(selfRes.scenario, 1).includes(PREPARING))

    // Part B: Idle queue -> PR #1 (ready + preparing + bug, later) does NOT jump ahead of PR #2 (ready, earlier)
    const idleRes = run('dequeue', {
      gitBareRepo: fix.bareDir,
      prs: [
        pr(1, {
          headRefName: 'feat-1',
          headRefOid: head1,
          labels: [{ name: READY }, { name: PREPARING }, { name: PRIORITY }],
          timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T02:00:00Z' }],
        }),
        pr(2, {
          headRefName: 'feat-2',
          headRefOid: head2,
          labels: [{ name: READY }],
          timeline: [{ event: 'labeled', label: { name: READY }, created_at: '2026-01-01T01:00:00Z' }],
        }),
      ],
    })
    assertOk(idleRes, /FIFO queue order: #2, #1/)
    assert.ok(labelsOf(idleRes.scenario, 2).includes(PROCESSING))
    assert.ok(!labelsOf(idleRes.scenario, 1).includes(PROCESSING))

    // Part C: MQ_PRIORITY_LABEL='' disables express preemption completely
    const disabledRes = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: head1,
            labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          }),
          pr(2, {
            headRefName: 'feat-2',
            headRefOid: head2,
            labels: [{ name: READY }, { name: PRIORITY }],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false', MQ_PRIORITY_LABEL: '' },
    )
    assertOk(disabledRes, /Holding transaction lock without merging/)
    assert.equal(disabledRes.scenario.prs?.[1]?.state, 'OPEN')
    assert.equal(disabledRes.scenario.mergeOps, undefined)
    assert.ok(labelsOf(disabledRes.scenario, 1).includes(PROCESSING))
  } finally {
    fix.cleanup()
  }
})

test('#192 TOCTOU regression: preparing + verify_patch_id=true refuses git push on u0 change, keeps oldHead & lock, posts conflict marker, and prevents blind merge if preparing is concurrently removed', () => {
  const fix = createGitFixture()
  try {
    // PR 1 (preparing) changes other.txt + unique.txt
    git(fix.workDir, ['checkout', '-b', 'feat-1', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-shared\n')
    git(fix.workDir, ['commit', '-am', 'shared change', '--quiet'])
    writeFileSync(join(fix.workDir, 'unique.txt'), 'unique\n')
    git(fix.workDir, ['add', 'unique.txt'])
    git(fix.workDir, ['commit', '-m', 'unique change', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'feat-1', '--quiet'])
    const oldHead1 = fix.headOf('feat-1')

    // Express bug PR #2 lands the same change to other.txt -> triggers sync preemption + inFlight rebase whose u0 changes!
    git(fix.workDir, ['checkout', '-b', 'bug-2', 'main', '--quiet'])
    writeFileSync(join(fix.workDir, 'other.txt'), 'other-shared\n')
    git(fix.workDir, ['commit', '-am', 'bug lands shared change', '--quiet'])
    git(fix.workDir, ['push', '-u', 'origin', 'bug-2', '--quiet'])
    const bugHead = fix.headOf('bug-2')

    const res = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        advanceBaseOnMerge: true,
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: oldHead1,
            labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          }),
          pr(2, {
            headRefName: 'bug-2',
            headRefOid: bugHead,
            labels: [{ name: READY }, { name: PRIORITY }],
            rollupNodes: [],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false', MQ_VERIFY_PATCH_ID: 'true' },
    )
    assertOk(res, /Directly merged express PR #2/)
    assert.match(res.stdout, /Refusing to push preparing PR #1.*changed zero-context patch-id/)

    // CRITICAL (#192): PR #1 MUST NOT have been force-pushed! Remote head stays at oldHead1 (still behind new main)
    assert.equal(fix.headOf('feat-1'), oldHead1)
    assert.equal(res.scenario.prs?.[0]?.state, 'OPEN')
    assert.ok(labelsOf(res.scenario, 1).includes(PROCESSING))
    assert.ok(labelsOf(res.scenario, 1).includes(READY))
    assert.ok(labelsOf(res.scenario, 1).includes(PREPARING))
    assert.ok(!labelsOf(res.scenario, 1).includes(ACTION_REQUIRED))
    const conflictComment = res.scenario.comments?.find((c) => c.pr === 1)?.body || ''
    assert.match(conflictComment, new RegExp(`^<!-- merge-queue:conflict head=${oldHead1} -->`))
    assert.match(conflictComment, /patch-id \(u0\): `[0-9a-f]{40}` -> `[0-9a-f]{40}`/)
    assert.match(conflictComment, /replay\/re-publish evidence/i)

    // Re-running dequeue while still preparing deduplicates the conflict comment and STILL refuses push
    const second = run('dequeue', res.scenario, { MQ_REQUIRE_CHECKS: 'false', MQ_VERIFY_PATCH_ID: 'true' })
    assertOk(second, /Conflict comment already posted for PR #1.*skipping duplicate comment/)
    assert.equal(fix.headOf('feat-1'), oldHead1)
    assert.equal(second.scenario.comments?.filter((c) => c.pr === 1).length, 1)

    // TOCTOU race check: if tally concurrently removes preparing_label right after,
    // next dequeue sees oldHead1 is STILL behind main, re-checks u0, and safely EVICTS (patch_changed) instead of blind-merging!
    const concurrentUnlabelScenario: FakeScenario = {
      ...second.scenario,
      mergeOps: [],
      prs: second.scenario.prs?.map((item) =>
        item.number === 1 ? { ...item, labels: [{ name: READY }, { name: PROCESSING }] } : item,
      ),
    }
    const afterRace = run('dequeue', concurrentUnlabelScenario, {
      MQ_REQUIRE_CHECKS: 'false',
      MQ_VERIFY_PATCH_ID: 'true',
    })
    assertOk(afterRace, /Evicting PR #1 \(patch_changed\)/)
    assert.equal(fix.headOf('feat-1'), oldHead1)
    assert.equal(afterRace.scenario.prs?.[0]?.state, 'OPEN')
    assert.deepEqual(afterRace.scenario.mergeOps, [{ pr: 1, args: ['1', '--disable-auto'] }])
    assert.deepEqual(labelsOf(afterRace.scenario, 1), [ACTION_REQUIRED])

    // When verify_patch_id=false, preparing PR with u0 divergence IS allowed to push
    const verifyOff = run(
      'dequeue',
      {
        gitBareRepo: fix.bareDir,
        prs: [
          pr(1, {
            headRefName: 'feat-1',
            headRefOid: oldHead1,
            labels: [{ name: READY }, { name: PROCESSING }, { name: PREPARING }],
          }),
        ],
      },
      { MQ_REQUIRE_CHECKS: 'false', MQ_VERIFY_PATCH_ID: 'false' },
    )
    assertOk(verifyOff, /Rebased preparing PR #1 onto main.*Holding transaction lock/)
    assert.notEqual(fix.headOf('feat-1'), oldHead1)
  } finally {
    fix.cleanup()
  }
})

