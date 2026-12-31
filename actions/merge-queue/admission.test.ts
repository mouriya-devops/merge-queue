import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BranchComparer, decide, type Participant, parseEntry, parseGrants, renderGrants } from './admission.ts'

function own(pr: number, overrides: Partial<Participant> = {}): Participant {
  return { pr, head: `h${pr}`, at: `2026-01-0${pr}T00:00:00Z`, key: `o/r/${pr}`, phase: 'verifying', express: false, ...overrides }
}

type Clash = (a: Participant, b: Participant) => boolean

const among =
  (...pairs: readonly (readonly [number, number])[]): Clash =>
  (a, b) =>
    pairs.some(([x, y]) => (a.pr === x && b.pr === y) || (a.pr === y && b.pr === x))

const waits = (participants: readonly Participant[], clash: Clash): Record<number, readonly number[]> =>
  Object.fromEntries(decide(participants, clash))

test('only conflicting PRs wait, and always the later one for the earlier one', () => {
  assert.deepEqual(waits([own(3), own(1), own(2)], among([1, 3])), { 1: [], 2: [], 3: [1] })
})

test('equal numbers are ordered by key, so every repository picks the same order', () => {
  const at = '2026-01-01T00:00:00Z'
  assert.deepEqual(waits([own(1, { at, key: 'o/z/9' }), own(2, { at, key: 'o/a/1' })], among([1, 2])), { 1: [2], 2: [] })
})

test('a PR that stepped aside holds nobody back but keeps its number', () => {
  assert.deepEqual(waits([own(1, { phase: 'away' }), own(2)], among([1, 2])), { 1: [], 2: [] })
  assert.deepEqual(waits([own(1), own(2)], among([1, 2])), { 1: [], 2: [1] })
})

test('an express PR holds back every conflicting PR until it lands, even while it is stalled, and waits for none of them', () => {
  const late = own(3, { express: true, phase: 'away' })
  assert.deepEqual(waits([own(1), own(2), late], among([1, 3])), { 1: [3], 2: [], 3: [] })
})

test('a finished PR still waits for a conflicting express PR, and a later express PR waits for an earlier one', () => {
  const participants = [own(1, { phase: 'committed' }), own(2, { express: true }), own(3, { express: true })]
  assert.deepEqual(waits(participants, among([1, 2], [2, 3])), { 1: [2], 2: [], 3: [2] })
})

test('queue entries are read only when every field is valid', () => {
  const ref = 'refs/tally/queue/o/r/7'
  const body = { pr: 12, enteredAt: '2026-01-01T00:00:00Z', phase: 'verifying', bug: false }
  assert.deepEqual(parseEntry(ref, '2026-01-02T00:00:00Z', `tally queue\n\n${JSON.stringify(body)}`), {
    ...body,
    key: 'o/r/7',
    updatedAt: '2026-01-02T00:00:00Z',
  })
  for (const bad of [{ pr: '12' }, { enteredAt: 'soon' }, { phase: 'done' }, { bug: undefined }]) {
    assert.equal(parseEntry(ref, '', JSON.stringify({ ...body, ...bad })), null)
  }
  assert.equal(parseEntry(ref, '', 'no json'), null)
})

test('published admissions read back unchanged', () => {
  const grants = {
    7: { head: 'a', state: 'waiting', waitingFor: [3], express: false, base: 'conflict' },
    9: { head: 'b', state: 'admitted', waitingFor: [], express: true, base: 'clean' },
  } as const
  assert.deepEqual(parseGrants(renderGrants(grants)), grants)
})

test('branches clash when either patch cannot be laid unchanged on the other, whatever the base of each', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mq-compare-'))
  const git = (...args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf-8' }).trim()
  const branch = (name: string, file: string, content: string, from = 'main'): string => {
    git('checkout', '--quiet', '-b', name, from)
    writeFileSync(join(dir, file), content)
    git('add', '.')
    git('commit', '--quiet', '-m', name)
    return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '--quiet', '-b', 'main')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.com')
    writeFileSync(join(dir, 'a.txt'), 'L1\nL2\nL3\nL4\nL5\nL6\nL7\n')
    git('add', '.')
    git('commit', '--quiet', '-m', 'base')
    const near = branch('near', 'a.txt', 'L1\nL2\nL3-near\nL4\nL5\nL6\nL7\n')
    const far = branch('far', 'a.txt', 'L1\nL2\nL3\nL4\nL5\nL6\nL7-far\n')
    const same = branch('same', 'a.txt', 'L1\nL2\nL3-same\nL4\nL5\nL6\nL7\n')
    const absorbed = branch('absorbed', 'a.txt', 'L1\nL2\nL3-near\nL4\nL5\nL6\nL7-far\n')
    git('checkout', '--quiet', 'main')
    writeFileSync(join(dir, 'main.txt'), 'moved\n')
    git('add', '.')
    git('commit', '--quiet', '-m', 'main moves')
    const fresh = branch('fresh', 'b.txt', 'fresh\n')

    const comparer = new BranchComparer(dir, 'main')
    assert.equal(comparer.clash(near, far), false)
    assert.equal(comparer.clash(near, fresh), false)
    assert.equal(comparer.clash(near, same), true)
    assert.equal(comparer.clash(near, absorbed), true)
    assert.equal(comparer.clash(absorbed, near), true)
    assert.equal(comparer.fitsTarget(near), true)

    git('checkout', '--quiet', 'main')
    writeFileSync(join(dir, 'a.txt'), 'L1\nL2\nL3-main\nL4\nL5\nL6\nL7\n')
    git('commit', '--quiet', '-am', 'main takes L3')
    const later = new BranchComparer(dir, 'main')
    assert.equal(later.fitsTarget(near), false)
    assert.equal(later.clash(near, same), true)
    assert.equal(later.clash(near, fresh), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
