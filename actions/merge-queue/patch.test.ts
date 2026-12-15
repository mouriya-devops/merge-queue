import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  EMPTY_PATCH,
  isPatchId,
  patchIdOfDiff,
  patchIdsOfDiff,
  patchIdsOfRange,
  patchIdU0OfDiff,
  stripDiffContext,
} from './patch.ts'

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mq-patch-test-'))
  git(dir, ['init', '-b', 'main', '--quiet'])
  git(dir, ['config', 'user.name', 'Test'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  return dir
}

test('empty diff yields EMPTY_PATCH and empty stripDiffContext', () => {
  assert.equal(stripDiffContext(''), '')
  assert.equal(stripDiffContext('   \n  '), '')
  assert.equal(patchIdOfDiff(''), EMPTY_PATCH)
  assert.equal(patchIdU0OfDiff('  \n'), EMPTY_PATCH)
  assert.equal(isPatchId(EMPTY_PATCH), true)
  assert.equal(isPatchId('not-a-sha'), false)
})

test('stripDiffContext strips context lines, preserves +/-/no-newline markers and binary patches', () => {
  const diff = [
    'diff --git a/a.txt b/a.txt',
    'index 1111111..2222222 100644',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,4 +1,4 @@',
    ' keep1',
    '-old',
    '+new',
    '\\ No newline at end of file',
    ' keep2',
    'diff --git a/bin.dat b/bin.dat',
    'GIT binary patch',
    'literal 3',
    'KcmZQzU|<0R00031',
    '',
    'literal 0',
    'HcmV?d00001',
    '',
  ].join('\n')

  const stripped = stripDiffContext(diff)
  assert.equal(
    stripped,
    [
      'diff --git a/a.txt b/a.txt',
      'index 1111111..2222222 100644',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,1 +1,1 @@',
      '-old',
      '+new',
      '\\ No newline at end of file',
      'diff --git a/bin.dat b/bin.dat',
      'GIT binary patch',
      'literal 3',
      'KcmZQzU|<0R00031',
      '',
      'literal 0',
      'HcmV?d00001',
      '',
    ].join('\n'),
  )
  assert.equal(isPatchId(patchIdOfDiff(diff)), true)
  assert.equal(isPatchId(patchIdU0OfDiff(diff)), true)
})

test('stripDiffContext splits separated hunks and handles multiple @@ headers', () => {
  const diff = [
    'diff --git a/f.txt b/f.txt',
    '--- a/f.txt',
    '+++ b/f.txt',
    '@@ -1,5 +1,6 @@',
    '+top',
    ' mid1',
    ' mid2',
    '-old',
    '+new',
    '@@ -20,2 +21,3 @@',
    '+bottom',
  ].join('\n')

  const stripped = stripDiffContext(diff)
  assert.equal(
    stripped,
    [
      'diff --git a/f.txt b/f.txt',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@ -1,0 +1,1 @@',
      '+top',
      '@@ -1,1 +1,1 @@',
      '-old',
      '+new',
      '@@ -1,0 +1,1 @@',
      '+bottom',
    ].join('\n'),
  )
})

test('context-only shift changes full patchId but preserves patchIdU0 across rebase', () => {
  const dir = makeTempRepo()
  try {
    writeFileSync(join(dir, 'file.txt'), 'L1\nL2\nL3\nL4\nL5\nL6\nL7\n')
    git(dir, ['add', 'file.txt'])
    git(dir, ['commit', '-m', 'base'])

    // Feature branch edits L5
    git(dir, ['checkout', '-b', 'feat'])
    writeFileSync(join(dir, 'file.txt'), 'L1\nL2\nL3\nL4\nL5-feat\nL6\nL7\n')
    git(dir, ['commit', '-am', 'feat edit L5'])

    // Main edits adjacent context line L3 (within 3-line unified diff context, no conflict)
    git(dir, ['checkout', 'main'])
    writeFileSync(join(dir, 'file.txt'), 'L1\nL2\nL3-main\nL4\nL5\nL6\nL7\n')
    git(dir, ['commit', '-am', 'main edit L3'])

    git(dir, ['checkout', 'feat'])
    const before = patchIdsOfRange(dir, 'main', 'HEAD')
    git(dir, ['rebase', 'main'])
    const after = patchIdsOfRange(dir, 'main', 'HEAD')

    assert.notEqual(before.patchId, after.patchId, 'nearby context change should alter full patchId')
    assert.equal(before.patchIdU0, after.patchIdU0, 'zero-context u0 patchId must be conserved')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('partial hunk absorption during rebase diverges BOTH patchId and patchIdU0', () => {
  const dir = makeTempRepo()
  try {
    writeFileSync(join(dir, 'a.txt'), 'a1\n')
    writeFileSync(join(dir, 'b.txt'), 'b1\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-m', 'base'])

    // Feature branch changes both a.txt and b.txt in two commits
    git(dir, ['checkout', '-b', 'feat'])
    writeFileSync(join(dir, 'a.txt'), 'a2\n')
    git(dir, ['commit', '-am', 'change a'])
    writeFileSync(join(dir, 'b.txt'), 'b2\n')
    git(dir, ['commit', '-am', 'change b'])

    // Main independently lands the exact change to a.txt
    git(dir, ['checkout', 'main'])
    writeFileSync(join(dir, 'a.txt'), 'a2\n')
    git(dir, ['commit', '-am', 'main lands a2'])

    git(dir, ['checkout', 'feat'])
    const before = patchIdsOfRange(dir, 'main', 'HEAD')
    git(dir, ['rebase', 'main'])
    const after = patchIdsOfRange(dir, 'main', 'HEAD')

    assert.notEqual(before.patchId, after.patchId)
    assert.notEqual(before.patchIdU0, after.patchIdU0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('patchIdsOfDiff matches patchIdsOfRange on identical canonical diff', () => {
  const dir = makeTempRepo()
  try {
    writeFileSync(join(dir, 'x.txt'), 'hello\n')
    git(dir, ['add', 'x.txt'])
    git(dir, ['commit', '-m', 'init'])
    git(dir, ['checkout', '-b', 'topic'])
    writeFileSync(join(dir, 'x.txt'), 'hello\nworld\n')
    git(dir, ['commit', '-am', 'add world'])

    const fromRange = patchIdsOfRange(dir, 'main', 'HEAD')
    const rawDiff = git(dir, [
      '-c',
      'diff.algorithm=myers',
      '-c',
      'diff.renames=false',
      '-c',
      'diff.noprefix=false',
      'diff',
      '--no-ext-diff',
      '--no-color',
      'main..HEAD',
    ])
    const fromDiff = patchIdsOfDiff(`${rawDiff}\n`)
    assert.deepEqual(fromRange, fromDiff)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
