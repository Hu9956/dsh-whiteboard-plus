import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, isAbsolute, sep } from 'node:path'

const MAX_SYMLINK_HOPS = 32

/**
 * Resolve a path to its canonical form, following symlinks for the deepest
 * existing ancestor (including dangling symlinks via lstat + readlink) so that
 * not-yet-created files inside symlinked directories are evaluated against
 * their real target location. Returns `null` on ELOOP / EACCES / non-ENOENT
 * errors so containment checks fail closed.
 */
export function realPathSmart(p, hopCount = 0) {
  if (!p || typeof p !== 'string' || hopCount > MAX_SYMLINK_HOPS) return null
  let cur = resolve(p)
  const missing = []
  let curStat = null

  while (true) {
    try {
      curStat = lstatSync(cur)
      break
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const parent = dirname(cur)
        if (parent === cur) break
        missing.push(basename(cur))
        cur = parent
        continue
      }
      return null
    }
  }

  if (curStat) {
    try {
      cur = realpathSync(cur)
    } catch (err) {
      if (err && err.code === 'ENOENT' && curStat.isSymbolicLink()) {
        try {
          const realParent = realpathSync(dirname(cur))
          const linkTarget = readlinkSync(cur)
          let next = resolve(realParent, linkTarget)
          for (let i = missing.length - 1; i >= 0; i--) {
            next = join(next, missing[i])
          }
          return realPathSmart(next, hopCount + 1)
        } catch {
          return null
        }
      }
      return null
    }
  }

  for (let i = missing.length - 1; i >= 0; i--) {
    cur = join(cur, missing[i])
  }
  return cur
}

/**
 * Check if `child` resolves to a location inside `parent`.
 * Symlink-aware via `realPathSmart`, which already canonicalizes case on
 * case-insensitive filesystems (macOS/Windows realpathSync returns the
 * on-disk casing). No case-folded string compare — that would bypass
 * containment on case-sensitive filesystems (Linux, case-sensitive APFS).
 */
export function isPathInside(child, parent) {
  if (!child || !parent) return false
  const rParent = realPathSmart(parent)
  const rChild = realPathSmart(child)
  if (!rParent || !rChild) return false
  if (rParent === rChild) return true
  const rel = relative(rParent, rChild)
  return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Sanitize an incoming file name: strip directory segments on both
 * `/` and `\\` separators, reject control / traversal names.
 */
export function sanitizeFilename(rawName) {
  const cleaned = String(rawName || '').trim().replace(/\\/g, '/')
  const base = basename(cleaned)
  if (!base || base === '.' || base === '..' || base.includes('\0') || /[\x00-\x1f]/.test(base)) return ''
  // Reject characters that break HTML rendering or shell quoting in file names.
  if (/[<>&"']/.test(base)) return ''
  return base
}

/**
 * Turn an absolute path into a `~`-abbreviated display form when under $HOME,
 * enforcing a strict path-separator boundary so `/Users/foo` never matches
 * `/Users/foobar`, and preserving full paths outside $HOME.
 */
export function toDisplayPath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return ''
  try {
    const rawHome = process.env.HOME || homedir()
    const cleanHome = rawHome ? resolve(rawHome) : ''
    const normalized = resolve(targetPath)
    if (cleanHome && normalized === cleanHome) return '~'
    if (cleanHome && normalized.startsWith(cleanHome + sep)) {
      return '~' + normalized.slice(cleanHome.length)
    }
  } catch {}
  return targetPath
}
