import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { readdir, stat, lstat, readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises'
import { basename, relative, join, normalize, resolve, sep, dirname, extname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerWhiteboardTools } from './tools/index.js'
import { realPathSmart, isPathInside, sanitizeFilename, toDisplayPath } from './lib/paths.js'
import { atomicWriteFile } from './lib/atomic-write.js'

const here = dirname(fileURLToPath(import.meta.url))
const distRoot = resolve(here, '../dist-web')
const distIndex = join(distRoot, 'index.html')
const MAX_BODY_BYTES = 32 * 1024 * 1024
const MAX_SCANNED_FILES = 500
const SSE_HEARTBEAT_MS = 25_000

function isRegularFileSync(p) {
  try { return statSync(p).isFile() } catch { return false }
}

function createHttpError(statusCode, message) {
  const err = new Error(message)
  err.statusCode = statusCode
  return err
}

function stripTransientBoardFields(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {}
  const { operations: _ops, selection: _sel, ...rest } = obj
  return rest
}

/** Retrieve the dedicated central whiteboard directory (~/.dsh/whiteboards) */
export function getWhiteboardDir() {
  const custom = process.env.DSH_WHITEBOARD_DIR
  const dir = custom ? resolve(custom) : resolve(join(homedir(), '.dsh', 'whiteboards'))
  if (!existsSync(dir)) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch {}
  }
  return dir
}

/** Resolve incoming file path against whiteboard library and registered workspaces */
function resolveFilePath(filePath, ctx, wsParam) {
  if (!filePath || typeof filePath !== 'string') return null
  // Callers already hand us plain strings (query param via searchParams.get,
  // JSON body fields, tool args). Do NOT decodeURIComponent again — that would
  // corrupt names that legitimately contain '%' (e.g. 'a%20b.drawnix').
  const decoded = filePath

  // Disallow null byte attacks
  if (decoded.includes('\0')) return null

  const whiteboardDir = getWhiteboardDir()
  const workspaces = getWorkspaces(ctx)
  let resolved = null

  if (isAbsolute(decoded)) {
    resolved = normalize(decoded)
  } else if (/^(Users|home|var|tmp|opt|private)\//.test(decoded)) {
    // LLM 偶尔会把绝对路径的首个 '/' 丢失（"Users/x" 而不是 "/Users/x"）。
    // 只在它确实指向已存在的普通文件时才当作绝对路径，否则留给相对路径解析。
    const candidate = '/' + decoded
    if (isRegularFileSync(candidate)) {
      resolved = normalize(candidate)
    }
  }

  if (!resolved) {
    if (wsParam === 'library') {
      resolved = resolve(whiteboardDir, decoded)
    } else if (wsParam && wsParam !== 'all') {
      resolved = resolve(wsParam, decoded)
    } else {
      // 优先在统一白板库中查找
      const libraryCandidate = resolve(whiteboardDir, decoded)
      if (isRegularFileSync(libraryCandidate)) {
        resolved = libraryCandidate
      } else {
        // 兼容在已注册工作区中查找
        for (const ws of workspaces) {
          if (ws && ws.path) {
            const candidate = resolve(ws.path, decoded)
            if (isRegularFileSync(candidate)) {
              resolved = candidate
              break
            }
          }
        }
        if (!resolved) {
          resolved = libraryCandidate
        }
      }
    }
  }

  // Security check 1: Extension must be .drawnix or .drawnix.json
  const lower = resolved.toLowerCase()
  if (!lower.endsWith('.drawnix') && !lower.endsWith('.drawnix.json')) {
    return null
  }

  // Security check 2: Must reside within whiteboard library or one of the registered workspaces
  // realPathSmart resolves symlinks (including dangling symlinks) so a symlink inside an allowed root cannot escape it.
  const allowedRoots = [whiteboardDir, ...workspaces.map(ws => ws.path).filter(Boolean)]
  const isAllowed = allowedRoots.some(root => isPathInside(resolved, root))
  if (!isAllowed) {
    return null
  }

  return resolved
}


const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

// 名称与版本只在 package.json 维护一处：此前两处手工同步已漂移过（0.2.13 vs 0.2.12）。
// src/index.js 与 lib/index.js 解析 '../package.json' 都指向包根目录。
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

export const name = 'dsh-whiteboard-plus'

export const manifest = {
  apiVersion: 'dsh-std/v1',
  kind: 'Presentation',
  name: pkg.name,
  version: pkg.version,
}

function ensurePlainObjectBody(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createHttpError(400, '请求体必须是 JSON 对象')
  }
  return parsed
}

/** Helper to parse JSON body from incoming HTTP request with size cap & strict object check */
function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  if (req.body !== undefined) {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && !Array.isArray(req.body)) {
      return Promise.resolve(req.body)
    }
    if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
      const bufLen = Buffer.isBuffer(req.body) ? req.body.length : Buffer.byteLength(req.body, 'utf-8')
      if (bufLen > maxBytes) {
        return Promise.reject(createHttpError(413, '请求体过大'))
      }
      try {
        const text = req.body.toString('utf-8').trim()
        const parsed = text ? JSON.parse(text) : {}
        return Promise.resolve(ensurePlainObjectBody(parsed))
      } catch (err) {
        return Promise.reject(err?.statusCode ? err : createHttpError(400, '无效的 JSON 请求体'))
      }
    }
    return Promise.reject(createHttpError(400, '请求体必须是 JSON 对象'))
  }

  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let totalBytes = 0
    let settled = false

    const fail = (err) => {
      if (settled) return
      settled = true
      rejectBody(err)
    }

    req.on('data', chunk => {
      if (settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > maxBytes) {
        fail(createHttpError(413, '请求体过大'))
        try { req.destroy?.() } catch {}
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      try {
        const text = Buffer.concat(chunks).toString('utf-8').trim()
        const parsed = text ? JSON.parse(text) : {}
        resolveBody(ensurePlainObjectBody(parsed))
      } catch (err) {
        rejectBody(err?.statusCode ? err : createHttpError(400, '无效的 JSON 请求体'))
      }
    })
    req.on('error', (err) => fail(err))
    if (req.isPaused && req.isPaused()) {
      req.resume()
    }
  })
}

/** Retrieve available workspaces from DSH context or safe process.cwd() fallback */
function getWorkspaces(ctx) {
  const list = []
  try {
    const registry = ctx?.get?.('workspaceRegistry') || ctx?.workspaceRegistry
    // 官方 WorkspaceRegistry 没有 current/getActive，只用 list()。
    if (registry && typeof registry.list === 'function') {
      const items = registry.list()
      for (const item of items) {
        if (item?.path && !list.some(w => w.path === resolve(item.path))) {
          list.push({
            id: item.id || item.path,
            path: resolve(item.path),
            title: item.title || basename(item.path),
          })
        }
      }
    }
  } catch {}

  // 仅当 workspaceRegistry 为空时考虑 process.cwd()，且严格排除根目录、$HOME、/tmp 与 ~/.dsh 内部目录
  // （Desktop 宿主下 cwd 常为 ~/.dsh/profiles/desktop，终端在 ~ 启动时 cwd 为 $HOME，范围过大）。
  if (list.length === 0) {
    try {
      const cwd = process.cwd()
      const resolvedCwd = cwd ? resolve(cwd) : ''
      const cleanHome = resolve(process.env.HOME || homedir())
      const dshInternalRoot = join(cleanHome, '.dsh')
      const realCwd = resolvedCwd ? realPathSmart(resolvedCwd) : null
      const realTmp = realPathSmart('/tmp')
      const isForbiddenCwd =
        !resolvedCwd ||
        resolvedCwd === '/' ||
        resolvedCwd === cleanHome ||
        realCwd === realPathSmart(cleanHome) ||
        resolvedCwd === '/tmp' ||
        (realTmp && realCwd === realTmp) ||
        isPathInside(resolvedCwd, dshInternalRoot)
      if (!isForbiddenCwd) {
        list.push({
          id: 'cwd',
          path: resolvedCwd,
          title: basename(resolvedCwd) || resolvedCwd,
        })
      }
    } catch {}
  }

  return list
}

/** Recursively find .drawnix or .drawnix.json files in target directory with total file cap */
async function findDrawnixFiles(dir, maxDepth = 6, currentDepth = 0, state = { count: 0, maxFiles: MAX_SCANNED_FILES }) {
  if (currentDepth > maxDepth || state.count >= state.maxFiles) return []
  const files = []
  const IGNORE = new Set([
    'node_modules', '.git', '.next', 'dist', 'dist-web', 'build',
    '.dsh', '.vscode', '.idea', '.cache', '.turbo', 'coverage',
  ])

  try {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (state.count >= state.maxFiles) break
      if (entry.name.startsWith('.') && entry.name !== '.drawnix') continue
      if (IGNORE.has(entry.name)) continue

      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        const sub = await findDrawnixFiles(fullPath, maxDepth, currentDepth + 1, state)
        files.push(...sub)
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase()
        if (lower.endsWith('.drawnix') || lower.endsWith('.drawnix.json')) {
          try {
            const st = await stat(fullPath)
            state.count += 1
            files.push({
              name: entry.name,
              path: fullPath,
              relativePath: relative(dir, fullPath),
              size: st.size,
              mtime: st.mtimeMs,
            })
          } catch {}
        }
      }
    }
  } catch {}
  if (currentDepth === 0) {
    files.sort((a, b) => b.mtime - a.mtime)
  }
  return files
}

// iframe 与宿主同源，所有调用方都用相对路径，不需要 CORS。原先对任意 localhost 端口
// 回显 ACAO + credentials，等于允许本机其它端口的网页跨源读写/删除白板，已删除。
function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-cache, no-store, must-revalidate',
  })
  res.end(JSON.stringify(data))
}

export function apply(ctx) {
  /** Active SSE clients connected to /drawnix/api/events (scoped to this plugin instance) */
  const sseClients = new Set()
  /** Per-file serialization locks preventing concurrent save/rename/delete races */
  const fileLocks = new Map()

  function withFileLock(rawKey, fn) {
    const key = realPathSmart(rawKey) || resolve(rawKey)
    const prev = fileLocks.get(key) || Promise.resolve()
    const run = prev.then(fn, fn)
    const cleanup = () => {
      if (fileLocks.get(key) === tracked) {
        fileLocks.delete(key)
      }
    }
    const tracked = run.then(cleanup, cleanup)
    fileLocks.set(key, tracked)
    return run
  }

  /** Broadcast an event to all connected SSE clients (e.g. host client & standalone webview) */
  function broadcastEvent(type, data) {
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of sseClients) {
      try {
        client.write(payload)
      } catch {
        sseClients.delete(client)
      }
    }
  }

  // 注入 connection：官方 webServer 按路径匹配后直接调 handler，不做鉴权；每条路由需自己
  // 先问 connection.requestRejection（Host/Origin 围栏防 DNS rebinding 与跨站调用，
  // 登录 cookie 认证浏览器调用方）。写法照官方 open-in-app。
  ctx.inject(['webServer', 'connection'], (scope) => {
    // 插件卸载/重载时关闭已建立的 SSE 响应并清理心跳定时器。
    scope.effect(() => {
      const heartbeat = setInterval(() => {
        for (const c of sseClients) {
          try {
            c.write(': ping\n\n')
          } catch {
            sseClients.delete(c)
          }
        }
      }, SSE_HEARTBEAT_MS)
      heartbeat.unref?.()
      return () => {
        clearInterval(heartbeat)
        for (const c of sseClients) {
          try { c.end() } catch {}
        }
        sseClients.clear()
      }
    }, 'drawnix: sse lifecycle & heartbeat')

    scope.effect(() => scope.webServer.register({
      kind: 'prefix',
      path: '/drawnix',
      handler: async (req, res) => {
        // 静态资源、SSE、所有 API 都先过官方围栏；iframe 同源加载会自动带上登录 cookie。
        const rejection = scope.connection.requestRejection(req)
        if (rejection !== undefined) {
          res.statusCode = rejection
          res.end()
          return
        }

        const rawUrl = new URL(req.url ?? '/', 'http://x')
        const rawPath = rawUrl.pathname
        let relativePath = rawPath.slice('/drawnix'.length)
        if (relativePath === '' || relativePath === '/') {
          relativePath = '/index.html'
        }

        // ============================================================
        // REST APIs: Workspace & Whiteboard Document Management
        // ============================================================
        if (relativePath.startsWith('/api/')) {
          const apiPath = relativePath.slice('/api'.length)

          try {
            // 1. GET /drawnix/api/workspace: Returns active whiteboard library & all known workspaces
            if (apiPath === '/workspace' && req.method === 'GET') {
              const whiteboardDir = getWhiteboardDir()
              const workspaces = getWorkspaces(ctx)
              const displayPath = toDisplayPath(whiteboardDir)
              const current = {
                id: 'library',
                path: whiteboardDir,
                title: '我的白板库',
                displayPath,
              }
              sendJson(res, 200, { current, whiteboardDir, workspaces })
              return
            }

            // 2. GET /drawnix/api/files: Lists all .drawnix files in unified whiteboard library
            if (apiPath === '/files' && req.method === 'GET') {
              const wsParam = rawUrl.searchParams.get('workspace')
              const whiteboardDir = getWhiteboardDir()
              const workspaces = getWorkspaces(ctx)

              let targetDir = whiteboardDir
              if (wsParam && wsParam !== 'all' && wsParam !== 'library') {
                targetDir = resolve(wsParam)
                const allowedRoots = [whiteboardDir, ...workspaces.map(ws => ws.path).filter(Boolean)]
                const isAllowedWs = allowedRoots.some(root => isPathInside(targetDir, root))
                if (!isAllowedWs) {
                  sendJson(res, 403, { error: 'Access denied: Directory not authorized' })
                  return
                }
              }

              // Follow symlinks so findDrawnixFiles cannot escape allowed roots
              const realTargetDir = realPathSmart(targetDir)
              if (!realTargetDir) {
                sendJson(res, 403, { error: 'Access denied: Invalid directory' })
                return
              }
              const files = await findDrawnixFiles(realTargetDir, 2)
              sendJson(res, 200, {
                workspace: realTargetDir,
                whiteboardDir,
                files,
              })
              return
            }

            // 3. GET /drawnix/api/file: Reads a .drawnix file safely
            if (apiPath === '/file' && req.method === 'GET') {
              const filePath = rawUrl.searchParams.get('path')
              const wsParam = rawUrl.searchParams.get('workspace')
              if (!filePath) {
                sendJson(res, 400, { error: 'Missing path parameter' })
                return
              }
              const resolved = resolveFilePath(filePath, ctx, wsParam)
              if (!resolved) {
                sendJson(res, 403, { error: `无权访问或路径不在工作区内: ${filePath}` })
                return
              }
              const readSnapshot = await withFileLock(resolved, async () => {
                let curSt = null
                try { curSt = await stat(resolved) } catch {}
                if (!curSt || !curSt.isFile()) return null
                const rawText = await readFile(resolved, 'utf-8')
                return { st: curSt, contentStr: rawText }
              })
              if (!readSnapshot) {
                sendJson(res, 404, { error: `File not found: ${filePath}` })
                return
              }
              const { st, contentStr } = readSnapshot
              let json = null
              try {
                if (contentStr.trim()) {
                  const parsed = JSON.parse(contentStr)
                  if (Array.isArray(parsed)) {
                    json = { children: parsed }
                  } else if (parsed && typeof parsed === 'object') {
                    json = stripTransientBoardFields(parsed)
                    if (json.elements && !json.children) {
                      json.children = json.elements
                    }
                  }
                } else {
                  json = {
                    type: 'drawnix',
                    version: 1,
                    source: 'dsh',
                    children: [],
                    viewport: { zoom: 1 },
                  }
                }
              } catch (parseErr) {
                sendJson(res, 422, {
                  error: `文件 JSON 解析失败，内容可能损坏或被截断: ${parseErr.message}`,
                  corrupted: true,
                  name: basename(resolved),
                  path: resolved,
                })
                return
              }

              if (!json) {
                sendJson(res, 422, {
                  error: '文件内容不是合法的画板 JSON 数据',
                  corrupted: true,
                  name: basename(resolved),
                  path: resolved,
                })
                return
              }

              sendJson(res, 200, {
                name: basename(resolved),
                path: resolved,
                content: json,
                mtime: st.mtimeMs,
              })
              return
            }

            // 4. POST /drawnix/api/save: Saves whiteboard content to file safely
            if (apiPath === '/save' && req.method === 'POST') {
              const body = await readJsonBody(req)
              const { path: filePath, content, workspace: wsParam, mtime: expectedMtime, force } = body
              if (!filePath || typeof filePath !== 'string' || !content || typeof content !== 'object' || Array.isArray(content)) {
                sendJson(res, 400, { error: 'Missing path or invalid content (must be a JSON object)' })
                return
              }
              const resolved = resolveFilePath(filePath, ctx, wsParam)
              if (!resolved) {
                sendJson(res, 403, { error: `无权保存：目标路径超出工作区或文件类型不合法: ${filePath}` })
                return
              }

              const saveOutcome = await withFileLock(resolved, async () => {
                let currentSt = null
                try { currentSt = await stat(resolved) } catch {}
                if (currentSt && currentSt.isDirectory()) {
                  return { status: 400, payload: { error: '目标路径是目录而非白板文件' } }
                }

                // Concurrency check: reject if the file was deleted/renamed while an edit was in flight,
                // or if its current mtime differs from what the client last wrote/read (1000ms tolerance).
                if (typeof expectedMtime === 'number' && !force) {
                  if (!currentSt) {
                    return {
                      status: 409,
                      payload: {
                        error: '文件已被删除或重命名，已中止保存以防止旧文件复活。',
                        conflict: true,
                      },
                    }
                  }
                  if (Math.abs(currentSt.mtimeMs - expectedMtime) > 1000) {
                    return {
                      status: 409,
                      payload: {
                        error: '文件在外部已被修改，已中止保存以防止内容被覆盖。请重新加载画板以合并最新修改。',
                        conflict: true,
                        currentMtime: currentSt.mtimeMs,
                      },
                    }
                  }
                }

                // Preserve root metadata (type/version/source) so client edits are idempotent
                const existingMeta = {
                  type: 'drawnix',
                  version: 1,
                  source: 'dsh',
                }
                if (currentSt) {
                  try {
                    const raw = await readFile(resolved, 'utf-8')
                    const parsed = JSON.parse(raw)
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                      if (parsed.type) existingMeta.type = parsed.type
                      if (parsed.version) existingMeta.version = parsed.version
                      if (parsed.source) existingMeta.source = parsed.source
                    }
                  } catch {}
                }

                const cleanContent = stripTransientBoardFields(content)
                const mergedContent = {
                  ...existingMeta,
                  ...cleanContent,
                }

                await mkdir(dirname(resolved), { recursive: true })
                await atomicWriteFile(resolved, JSON.stringify(mergedContent, null, 2))
                const st = await stat(resolved)
                return {
                  status: 200,
                  payload: {
                    success: true,
                    path: resolved,
                    name: basename(resolved),
                    mtime: st.mtimeMs,
                  },
                }
              })

              sendJson(res, saveOutcome.status, saveOutcome.payload)
              return
            }

            // 5. POST /drawnix/api/create: Creates a new .drawnix file (defaults to whiteboard library)
            if (apiPath === '/create' && req.method === 'POST') {
              const body = await readJsonBody(req)
              let { workspace: wsDir, filename, content } = body
              if (content !== undefined && content !== null && (typeof content !== 'object' || Array.isArray(content))) {
                sendJson(res, 400, { error: 'Invalid content (must be a JSON object)' })
                return
              }
              const whiteboardDir = getWhiteboardDir()
              const workspaces = getWorkspaces(ctx)
              if (!wsDir || wsDir === 'library' || wsDir === 'all') {
                wsDir = whiteboardDir
              }
              wsDir = resolve(String(wsDir))
              const allowedRoots = [whiteboardDir, ...workspaces.map(ws => ws.path).filter(Boolean)]
              const isAllowedWs = allowedRoots.some(root => isPathInside(wsDir, root))
              if (!isAllowedWs) {
                sendJson(res, 403, { error: '无权在此目录创建文件' })
                return
              }
              const rawFilename = typeof filename === 'string' ? filename.trim() : ''
              if (rawFilename) {
                const safeName = sanitizeFilename(rawFilename)
                if (!safeName) {
                  sendJson(res, 400, { error: '非法文件名（不能包含 < > & " \' 或控制字符）' })
                  return
                }
                filename = safeName
              } else {
                filename = '白板.drawnix'
              }
              const lowerFilename = filename.toLowerCase()
              if (!lowerFilename.endsWith('.drawnix') && !lowerFilename.endsWith('.drawnix.json')) {
                filename += '.drawnix'
              }
              const targetPath = resolve(join(wsDir, filename))
              if (!isPathInside(targetPath, wsDir)) {
                sendJson(res, 403, { error: '非法路径，禁止目录穿越' })
                return
              }
              if (existsSync(targetPath)) {
                sendJson(res, 409, { error: `目标文件已存在: ${filename}` })
                return
              }
              await mkdir(dirname(targetPath), { recursive: true })

              const cleanContent = content ? stripTransientBoardFields(content) : {}
              const initialContent = {
                children: [],
                viewport: { zoom: 1 },
                ...cleanContent,
                type: 'drawnix',
                version: 1,
                source: (typeof cleanContent.source === 'string' && cleanContent.source) || 'dsh',
              }
              // flag 'wx'（O_CREAT|O_EXCL）让文件系统原子地拒绝已存在的文件：上面的 existsSync
              // 与这里隔着 await，并发同名创建会互相覆盖。不要改成临时文件 + rename，rename 会静默覆盖。
              try {
                await writeFile(targetPath, JSON.stringify(initialContent, null, 2), { encoding: 'utf-8', flag: 'wx' })
              } catch (err) {
                if (err?.code === 'EEXIST') {
                  sendJson(res, 409, { error: `目标文件已存在: ${filename}` })
                  return
                }
                throw err
              }
              const st = await stat(targetPath)
              sendJson(res, 200, {
                success: true,
                path: targetPath,
                name: basename(targetPath),
                mtime: st.mtimeMs,
              })
              return
            }

            // 6. POST /drawnix/api/rename: Renames an existing file
            if (apiPath === '/rename' && req.method === 'POST') {
              const body = await readJsonBody(req, 64 * 1024)
              const { oldPath, newName } = body
              if (!oldPath || typeof oldPath !== 'string' || !newName || typeof newName !== 'string') {
                sendJson(res, 400, { error: 'Missing oldPath or newName' })
                return
              }
              const resolvedOld = resolveFilePath(oldPath, ctx)
              if (!resolvedOld) {
                sendJson(res, 404, { error: '源文件不存在或无权访问' })
                return
              }
              let targetName = sanitizeFilename(newName)
              if (!targetName) {
                sendJson(res, 400, { error: '非法文件名' })
                return
              }
              const targetNameLower = targetName.toLowerCase()
              if (!targetNameLower.endsWith('.drawnix') && !targetNameLower.endsWith('.drawnix.json')) {
                targetName += '.drawnix'
              }
              const resolvedNew = join(dirname(resolvedOld), targetName)
              if (!resolveFilePath(resolvedNew, ctx)) {
                sendJson(res, 403, { error: '目标路径无权访问或不合法' })
                return
              }

              const renameOutcome = await withFileLock(resolvedOld, async () => {
                let stOld = null
                let stOldEntry = null
                try {
                  stOld = await stat(resolvedOld)
                  stOldEntry = await lstat(resolvedOld)
                } catch {}
                if (!stOld || !stOld.isFile() || !stOldEntry) {
                  return { status: 404, payload: { error: '源文件不存在或无权访问' } }
                }
                let stExistingNew = null
                try { stExistingNew = await lstat(resolvedNew) } catch {}
                if (stExistingNew) {
                  const isSameEntryCaseRename =
                    stExistingNew.dev === stOldEntry.dev &&
                    stExistingNew.ino === stOldEntry.ino &&
                    resolvedNew.toLowerCase() === resolvedOld.toLowerCase()
                  if (!isSameEntryCaseRename) {
                    return { status: 409, payload: { error: `目标文件已存在: ${targetName}` } }
                  }
                }
                if (resolvedNew !== resolvedOld) {
                  await rename(resolvedOld, resolvedNew)
                }
                const stNew = await stat(resolvedNew)
                return {
                  status: 200,
                  payload: {
                    success: true,
                    oldPath: resolvedOld,
                    newPath: resolvedNew,
                    name: targetName,
                    mtime: stNew.mtimeMs,
                  },
                }
              })

              sendJson(res, renameOutcome.status, renameOutcome.payload)
              return
            }

            // 7. POST /drawnix/api/delete: Deletes an existing .drawnix file safely
            if (apiPath === '/delete' && req.method === 'POST') {
              const body = await readJsonBody(req, 64 * 1024)
              const { path: targetReqPath } = body
              if (!targetReqPath || typeof targetReqPath !== 'string') {
                sendJson(res, 400, { error: 'Missing path parameter' })
                return
              }
              const resolved = resolveFilePath(targetReqPath, ctx)
              if (!resolved) {
                sendJson(res, 404, { error: '文件不存在或无权访问' })
                return
              }
              const deleteOutcome = await withFileLock(resolved, async () => {
                let st = null
                try { st = await stat(resolved) } catch {}
                if (!st || !st.isFile()) {
                  return { status: 404, payload: { error: '文件不存在或无权访问' } }
                }
                await unlink(resolved)
                return {
                  status: 200,
                  payload: {
                    success: true,
                    deletedPath: resolved,
                    name: basename(resolved),
                  },
                }
              })
              sendJson(res, deleteOutcome.status, deleteOutcome.payload)
              return
            }

            // 8. GET /drawnix/api/events: SSE Stream for real-time board events (auto-reveal)
            if (apiPath === '/events' && req.method === 'GET') {
              res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache, no-transform',
                'connection': 'keep-alive',
                'x-accel-buffering': 'no',
              })
              res.write(': sse connected\n\n')
              sseClients.add(res)
              req.on('close', () => {
                sseClients.delete(res)
              })
              return
            }

            sendJson(res, 404, { error: `Unknown API endpoint: ${apiPath}` })
            return
          } catch (err) {
            if (err?.statusCode === 400 || err?.statusCode === 413) {
              sendJson(res, err.statusCode, { error: err.message })
              return
            }
            scope.logger?.warn?.(`[drawnix] api error: ${err.message}`)
            sendJson(res, 500, { error: 'Internal server error' })
            return
          }
        }

        // ============================================================
        // Static Web Resource Serving
        // ============================================================
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405)
          res.end()
          return
        }

        let decodedRelPath = relativePath
        try {
          decodedRelPath = decodeURIComponent(relativePath)
        } catch {
          res.writeHead(400)
          res.end('Bad Request')
          return
        }
        if (decodedRelPath.includes('\0')) {
          res.writeHead(400)
          res.end('Bad Request')
          return
        }

        const target = resolve(normalize(join(distRoot, decodedRelPath)))
        if (!target.startsWith(distRoot + sep) && target !== distIndex) {
          res.writeHead(403)
          res.end('Forbidden')
          return
        }

        try {
          const body = await readFile(target)
          const ext = extname(target).toLowerCase()
          const type = MIME[ext] ?? 'application/octet-stream'
          res.writeHead(200, {
            'content-type': type,
            'cache-control': (ext === '.html' || ext === '.css' || ext === '.js') ? 'no-cache, no-store, must-revalidate' : 'public, max-age=31536000, immutable',
          })
          if (req.method === 'HEAD') {
            res.end()
          } else {
            res.end(body)
          }
        } catch (error) {
          if (error.code === 'ENOENT' || error.code === 'EISDIR' || error.code === 'ENOTDIR') {
            res.writeHead(404)
            res.end('Not Found')
            return
          }
          scope.logger?.warn?.(`[drawnix] static file error: ${error.message}`)
          res.writeHead(500)
          res.end('Internal Server Error')
        }
      },
    }), 'drawnix: web static server route')
  })

  // 2. Register DSH Agent Whiteboard Tools
  registerWhiteboardTools(ctx, {
    broadcastEvent,
    getWorkspaces,
    resolveFilePath,
    getWhiteboardDir,
    withFileLock,
  })
}
