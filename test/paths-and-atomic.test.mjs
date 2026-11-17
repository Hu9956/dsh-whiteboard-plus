import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, lstatSync, readFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realPathSmart, isPathInside, sanitizeFilename, toDisplayPath } from '../src/lib/paths.js'
import { atomicWriteFile } from '../src/lib/atomic-write.js'

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-wb-paths-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('isPathInside allows descendants and existing intra-root symlinks, rejects escapes and dangling symlinks', () => {
  withTempDir((base) => {
    const allowed = join(base, 'allowed')
    const outside = join(base, 'outside')
    mkdirSync(allowed, { recursive: true })
    mkdirSync(outside, { recursive: true })

    assert.equal(isPathInside(join(allowed, 'sub', 'a.drawnix'), allowed), true)
    assert.equal(isPathInside(join(outside, 'a.drawnix'), allowed), false)
    assert.equal(isPathInside(join(allowed, '..', 'outside', 'a.drawnix'), allowed), false)

    // Existing symlink escaping allowed root -> rejected
    const outsideFile = join(outside, 'secret.drawnix')
    writeFileSync(outsideFile, '{}')
    const linkEscape = join(allowed, 'escape.drawnix')
    symlinkSync(outsideFile, linkEscape)
    assert.equal(isPathInside(linkEscape, allowed), false)

    // Dangling symlink pointing outside allowed root -> MUST fail closed (was previously bypassed by existsSync=false!)
    const danglingFileEscape = join(allowed, 'dangling-escape.drawnix')
    symlinkSync(join(outside, 'not-created-yet.drawnix'), danglingFileEscape)
    assert.equal(isPathInside(danglingFileEscape, allowed), false)

    // Missing child underneath a dangling directory symlink pointing outside -> rejected
    const danglingDirEscape = join(allowed, 'dangling-dir')
    symlinkSync(join(outside, 'future-dir'), danglingDirEscape)
    assert.equal(isPathInside(join(danglingDirEscape, 'nested', 'board.drawnix'), allowed), false)

    // Dangling symlink whose target stays inside allowed root -> allowed
    const intraDangling = join(allowed, 'intra-dangling.drawnix')
    symlinkSync(join(allowed, 'future-sub', 'target.drawnix'), intraDangling)
    assert.equal(isPathInside(intraDangling, allowed), true)

    // Relative dangling symlink accessed through a deep symlinked directory pointing back to allowed root:
    // /allowed/sub1/sub2/dir_link -> /allowed, and /allowed/rel-dangling.drawnix -> ../outside/target.drawnix
    // Kernel resolves relative to /allowed (-> /outside/target.drawnix), NOT /allowed/sub1/sub2!
    const deepSub = join(allowed, 'sub1', 'sub2')
    mkdirSync(deepSub, { recursive: true })
    const dirLink = join(deepSub, 'dir_link')
    symlinkSync(allowed, dirLink)
    const relDangling = join(allowed, 'rel-dangling.drawnix')
    symlinkSync('../outside/not-yet.drawnix', relDangling)
    assert.equal(isPathInside(join(dirLink, 'rel-dangling.drawnix'), allowed), false)

    // Symlink loop -> returns null and fails closed without stack overflow
    const loopA = join(allowed, 'loop-a')
    const loopB = join(allowed, 'loop-b')
    symlinkSync(loopB, loopA)
    symlinkSync(loopA, loopB)
    assert.equal(realPathSmart(join(loopA, 'x.drawnix')), null)
    assert.equal(isPathInside(join(loopA, 'x.drawnix'), allowed), false)
  })
})

test('sanitizeFilename strips directories and rejects control/HTML/traversal names', () => {
  assert.equal(sanitizeFilename('arch.drawnix'), 'arch.drawnix')
  assert.equal(sanitizeFilename('../../etc/passwd.drawnix'), 'passwd.drawnix')
  assert.equal(sanitizeFilename('..\\..\\win\\board.drawnix'), 'board.drawnix')
  assert.equal(sanitizeFilename('..'), '')
  assert.equal(sanitizeFilename('.'), '')
  assert.equal(sanitizeFilename('evil\nname.drawnix'), '')
  assert.equal(sanitizeFilename('evil\x00name.drawnix'), '')
  assert.equal(sanitizeFilename('"><img src=x onerror=alert(1)>.drawnix'), '')
})

test('toDisplayPath enforces strict path-separator boundary on $HOME and preserves external paths', () => {
  const prevHome = process.env.HOME
  try {
    process.env.HOME = '/Users/foo'
    assert.equal(toDisplayPath('/Users/foo'), '~')
    assert.equal(toDisplayPath('/Users/foo/.dsh/whiteboards/a.drawnix'), '~/.dsh/whiteboards/a.drawnix')
    // Sibling prefix must NOT become ~bar/...
    assert.equal(toDisplayPath('/Users/foobar/a.drawnix'), '/Users/foobar/a.drawnix')
    // External volume path must preserve full path rather than truncating to basename
    assert.equal(toDisplayPath('/Volumes/External/boards/a.drawnix'), '/Volumes/External/boards/a.drawnix')
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
  }
})

test('atomicWriteFile writes atomically, preserves mode and symlinks, and rejects directories', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-wb-atomic-'))
  try {
    const target = join(base, 'board.drawnix')
    writeFileSync(target, '{"old":true}')
    chmodSync(target, 0o600)

    await atomicWriteFile(target, '{"children":[{"id":"1"}]}')
    assert.equal(readFileSync(target, 'utf8'), '{"children":[{"id":"1"}]}')
    assert.equal(lstatSync(target).mode & 0o777, 0o600)

    // Writing through a symlink updates the target file and keeps the symlink intact
    const linkPath = join(base, 'linked.drawnix')
    symlinkSync(target, linkPath)
    await atomicWriteFile(linkPath, '{"children":[{"id":"2"}]}')
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true)
    assert.equal(readFileSync(target, 'utf8'), '{"children":[{"id":"2"}]}')

    // Directory target rejects with EISDIR
    const dirTarget = join(base, 'folder.drawnix')
    mkdirSync(dirTarget)
    await assert.rejects(
      () => atomicWriteFile(dirTarget, '{}'),
      (err) => err && err.code === 'EISDIR',
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
