// Canonical patch-id and zero-context (u0) patch-id computation.
// Matches tally's `skills/gh-contract/src/patch.ts` algorithm byte-for-byte.
import { execFileSync } from 'node:child_process'

export type PatchId = string

export const EMPTY_PATCH: PatchId = '0'.repeat(40)

const PATCH_ID = /^[0-9a-f]{40}$/
const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024

export const isPatchId = (s: string): s is PatchId => PATCH_ID.test(s)

export interface PatchIds {
  readonly patchId: PatchId
  readonly patchIdU0: PatchId
}

export function stripDiffContext(diff: string): string {
  if (diff.trim() === '') return ''
  const lines = diff.split('\n')
  const out: string[] = []
  let inHunk = false
  let inBinary = false
  let hunkLines: string[] = []

  const flushHunk = (): void => {
    if (hunkLines.length === 0) return
    let oldCount = 0
    let newCount = 0
    for (const line of hunkLines) {
      if (line.startsWith('-')) oldCount += 1
      else if (line.startsWith('+')) newCount += 1
    }
    out.push(`@@ -1,${oldCount} +1,${newCount} @@`)
    out.push(...hunkLines)
    hunkLines = []
  }

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flushHunk()
      inHunk = false
      inBinary = false
      out.push(line)
      continue
    }
    if (inBinary) {
      out.push(line)
      if (line === '') inBinary = false
      continue
    }
    if (!inHunk) {
      if (line.startsWith('@@ ')) {
        inHunk = true
        continue
      }
      if (line === 'GIT binary patch') inBinary = true
      out.push(line)
      continue
    }
    if (line.startsWith('@@ ')) {
      flushHunk()
      continue
    }
    if (line.startsWith(' ')) {
      flushHunk()
      continue
    }
    if (line.startsWith('+') || line.startsWith('-') || line.startsWith('\\')) {
      hunkLines.push(line)
      continue
    }
    flushHunk()
    inHunk = false
    out.push(line)
  }
  flushHunk()
  return out.join('\n')
}

export function patchIdOfDiff(diff: string): PatchId {
  if (diff.trim() === '') return EMPTY_PATCH
  const stdout = execFileSync('git', ['patch-id', '--stable'], {
    encoding: 'utf-8',
    input: diff,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  })
  const id = stdout.trim().split(/\s+/)[0] ?? ''
  if (!isPatchId(id)) {
    throw new Error(`git patch-id: unexpected output ${JSON.stringify(stdout.trim())}`)
  }
  return id
}

export function patchIdU0OfDiff(diff: string): PatchId {
  return patchIdOfDiff(stripDiffContext(diff))
}

export function patchIdsOfDiff(diff: string): PatchIds {
  return {
    patchId: patchIdOfDiff(diff),
    patchIdU0: patchIdU0OfDiff(diff),
  }
}

export function patchIdsOfRange(dir: string, baseRef: string, head = 'HEAD'): PatchIds {
  const mergeBase = execFileSync('git', ['-C', dir, 'merge-base', baseRef, head], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  }).trim()
  return patchIdsBetween(dir, mergeBase, head)
}

export function patchIdsBetween(dir: string, from: string, to: string): PatchIds {
  const diff = execFileSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'diff.algorithm=myers',
      '-c',
      'diff.renames=false',
      '-c',
      'diff.noprefix=false',
      'diff',
      '--no-ext-diff',
      '--no-color',
      from,
      to,
    ],
    {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: GIT_MAX_BUFFER_BYTES,
    },
  )
  return patchIdsOfDiff(diff)
}
