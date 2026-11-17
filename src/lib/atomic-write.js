import { randomBytes } from 'node:crypto'
import { chmod, open, realpath, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/**
 * 原子写入：先写同目录临时文件并 fsync，再 rename 覆盖目标。
 * 直接 writeFile 会先 O_TRUNC 截断原文件，写入中途崩溃/ENOSPC 会留下半截 JSON。
 * - 先 realpath：目标是符号链接时写到真实文件，不把链接替换成普通文件。
 * - 保留原文件权限位；临时文件名带随机后缀，避免同一文件并发保存互相踩。
 * - 临时文件以 '.' 开头、'.tmp' 结尾，列表扫描不会把它当成白板。
 */
export async function atomicWriteFile(target, data) {
  let real = target
  try { real = await realpath(target) } catch {}
  let mode
  try {
    const st = await stat(real)
    if (st.isDirectory()) {
      const dirErr = new Error(`Target is a directory: ${target}`)
      dirErr.code = 'EISDIR'
      throw dirErr
    }
    mode = st.mode & 0o777
  } catch (err) {
    if (err && err.code === 'EISDIR') throw err
  }
  const tmp = join(dirname(real), `.${basename(real)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  try {
    const fh = await open(tmp, 'wx', mode ?? 0o644)
    try {
      await fh.writeFile(data, 'utf-8')
      await fh.sync()
    } finally {
      await fh.close()
    }
    // open 的 mode 受 umask 影响，这里显式恢复原文件权限
    if (mode !== undefined) await chmod(tmp, mode).catch(() => {})
    await rename(tmp, real)
  } catch (e) {
    await unlink(tmp).catch(() => {})
    throw e
  }
}
