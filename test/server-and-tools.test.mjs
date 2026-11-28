import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, name as pluginName, manifest } from '../src/index.js'

function createHarness({ whiteboardDir, workspaces = [], rejectCode = undefined } = {}) {
  const prevWbDir = process.env.DSH_WHITEBOARD_DIR
  process.env.DSH_WHITEBOARD_DIR = whiteboardDir

  const disposers = []
  let routeHandler = null
  const registeredTools = new Map()

  const webServer = {
    register(spec) {
      routeHandler = spec.handler
      return () => {
        if (routeHandler === spec.handler) routeHandler = null
      }
    },
  }
  const connection = {
    requestRejection: () => rejectCode,
  }
  const tools = {
    register(spec) {
      registeredTools.set(spec.name, spec)
      return () => registeredTools.delete(spec.name)
    },
  }
  const workspaceRegistry = {
    list: () => workspaces,
  }

  function makeScope() {
    return {
      webServer,
      connection,
      tools,
      workspaceRegistry,
      get(key) {
        if (key === 'workspaceRegistry') return workspaceRegistry
        if (key === 'webServer') return webServer
        if (key === 'connection') return connection
        if (key === 'tools') return tools
        return undefined
      },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      inject(_deps, cb) {
        cb(makeScope())
      },
      logger: { warn() {} },
    }
  }

  const ctx = makeScope()
  apply(ctx)

  async function request(method, url, { body, rawChunks } = {}) {
    const req = new EventEmitter()
    req.method = method
    req.url = url
    req.destroyed = false
    req.destroy = () => { req.destroyed = true }

    let statusCode = 200
    let headers = {}
    const outChunks = []
    let ended = false
    let resolveDone
    const donePromise = new Promise((r) => { resolveDone = r })

    const res = {
      get statusCode() { return statusCode },
      set statusCode(v) { statusCode = v },
      writeHead(code, hdrs = {}) {
        statusCode = code
        headers = { ...headers, ...hdrs }
      },
      write(chunk) {
        outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      },
      end(chunk) {
        if (chunk !== undefined) {
          outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        }
        ended = true
        resolveDone()
      },
    }

    const handlerPromise = routeHandler(req, res)
    queueMicrotask(() => {
      if (rawChunks) {
        for (const c of rawChunks) {
          if (req.destroyed) break
          req.emit('data', c)
        }
        if (!req.destroyed) req.emit('end')
      } else if (body !== undefined) {
        const raw = typeof body === 'string' ? body : JSON.stringify(body)
        req.emit('data', Buffer.from(raw, 'utf8'))
        req.emit('end')
      } else {
        req.emit('end')
      }
    })

    await Promise.race([handlerPromise, donePromise])
    const rawText = Buffer.concat(outChunks).toString('utf8')
    let json = null
    try { json = rawText ? JSON.parse(rawText) : null } catch {}
    return { statusCode, headers, rawText, json, req, res, ended }
  }

  function cleanup() {
    for (const d of disposers.reverse()) {
      try { d() } catch {}
    }
    if (prevWbDir === undefined) delete process.env.DSH_WHITEBOARD_DIR
    else process.env.DSH_WHITEBOARD_DIR = prevWbDir
  }

  return { request, registeredTools, cleanup }
}

test('plugin exports dsh-std manifest and Cordis name', () => {
  assert.equal(pluginName, 'dsh-whiteboard-plus')
  assert.equal(manifest.apiVersion, 'dsh-std/v1')
  assert.equal(manifest.name, '@kewen/dsh-whiteboard-plus')
})

test('connection.requestRejection blocks unauthenticated requests across API, SSE, and static routes', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-wb-auth-'))
  const h = createHarness({ whiteboardDir: join(base, 'wb'), rejectCode: 401 })
  try {
    assert.equal((await h.request('GET', '/drawnix/api/files')).statusCode, 401)
    assert.equal((await h.request('GET', '/drawnix/api/events')).statusCode, 401)
    assert.equal((await h.request('GET', '/drawnix/index.html')).statusCode, 401)
  } finally {
    h.cleanup()
    rmSync(base, { recursive: true, force: true })
  }
})

test('HTTP routes validate payloads, enforce 413 cap, handle workspace=library/all, strip transient fields, and serialize saves', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-wb-http-'))
  const wbDir = join(base, 'library')
  const wsDir = join(base, 'workspace-a')
  mkdirSync(wbDir, { recursive: true })
  mkdirSync(wsDir, { recursive: true })
  const h = createHarness({
    whiteboardDir: wbDir,
    workspaces: [{ id: 'ws-a', path: wsDir, title: 'Workspace A' }],
  })

  try {
    // 1. Create with workspace='library' strips transient operations/selection and avoids redundant elements:[]
    const createRes = await h.request('POST', '/drawnix/api/create', {
      body: {
        workspace: 'library',
        filename: 'arch',
        content: {
          children: [{ id: 'n1', type: 'geometry' }],
          operations: [{ type: 'set_selection' }],
          selection: ['n1'],
        },
      },
    })
    assert.equal(createRes.statusCode, 200)
    assert.equal(createRes.json.name, 'arch.drawnix')
    const diskCreated = JSON.parse(readFileSync(createRes.json.path, 'utf8'))
    assert.equal('operations' in diskCreated, false)
    assert.equal('selection' in diskCreated, false)
    assert.equal('elements' in diskCreated, false)

    // 2. GET /api/file with workspace='library' and workspace='all' resolves properly
    const fileLib = await h.request('GET', `/drawnix/api/file?path=${encodeURIComponent('arch.drawnix')}&workspace=library`)
    assert.equal(fileLib.statusCode, 200)
    assert.equal(fileLib.json.content.children.length, 1)

    const fileAll = await h.request('GET', `/drawnix/api/file?path=${encodeURIComponent('arch.drawnix')}&workspace=all`)
    assert.equal(fileAll.statusCode, 200)

    // 3. Invalid JSON / primitive / array / non-object content / illegal filename -> 400
    assert.equal((await h.request('POST', '/drawnix/api/save', { body: '{bad json' })).statusCode, 400)
    assert.equal((await h.request('POST', '/drawnix/api/save', { body: '["array"]' })).statusCode, 400)
    assert.equal((await h.request('POST', '/drawnix/api/create', { body: { filename: 'x', content: 'not-an-object' } })).statusCode, 400)
    const badCreateRes = await h.request('POST', '/drawnix/api/create', { body: { workspace: 'library', filename: 'A&B.drawnix' } })
    assert.equal(badCreateRes.statusCode, 400)
    assert.equal(existsSync(join(wbDir, '白板.drawnix')), false)

    // 4. Oversized body on /api/rename (> 64 KiB) -> 413 + destroys stream
    const bigChunk = Buffer.alloc(80 * 1024, 0x61)
    const tooBig = await h.request('POST', '/drawnix/api/rename', { rawChunks: [bigChunk] })
    assert.equal(tooBig.statusCode, 413)
    assert.equal(tooBig.req.destroyed, true)

    // 5. Concurrent saves serialize via withFileLock, and stale mtime (>1000ms diff) returns 409
    const [s1, s2] = await Promise.all([
      h.request('POST', '/drawnix/api/save', {
        body: { path: createRes.json.path, content: { children: [{ id: '1' }], operations: [{ type: 'insert_node' }] } },
      }),
      h.request('POST', '/drawnix/api/save', {
        body: { path: createRes.json.path, content: { children: [{ id: '2' }], selection: ['2'] } },
      }),
    ])
    assert.equal(s1.statusCode, 200)
    assert.equal(s2.statusCode, 200)
    const savedOnDisk = JSON.parse(readFileSync(createRes.json.path, 'utf8'))
    assert.equal('operations' in savedOnDisk, false)
    assert.equal('selection' in savedOnDisk, false)

    // Bump mtime by +5s externally -> stale mtime triggers 409 conflict
    const futureSec = (Date.now() + 5000) / 1000
    utimesSync(createRes.json.path, futureSec, futureSec)
    const conflictRes = await h.request('POST', '/drawnix/api/save', {
      body: { path: createRes.json.path, content: { children: [] }, mtime: s2.json.mtime },
    })
    assert.equal(conflictRes.statusCode, 409)
    assert.equal(conflictRes.json.conflict, true)

    // 6. Rename returns fresh mtime, allows case-only rename & no-op same-name rename, and blocks resurrecting deleted oldPath
    const renameRes = await h.request('POST', '/drawnix/api/rename', {
      body: { oldPath: createRes.json.path, newName: 'renamed-arch.drawnix' },
    })
    assert.equal(renameRes.statusCode, 200)
    assert.equal(typeof renameRes.json.mtime, 'number')
    assert.equal(renameRes.json.name, 'renamed-arch.drawnix')

    // Stale in-flight save carrying expectedMtime for the old renamed/deleted path MUST return 409 and NOT resurrect oldPath!
    const resurrectAttempt = await h.request('POST', '/drawnix/api/save', {
      body: { path: createRes.json.path, content: { children: [] }, mtime: s2.json.mtime },
    })
    assert.equal(resurrectAttempt.statusCode, 409)
    assert.equal(existsSync(createRes.json.path), false)

    // Case-only rename ('renamed-arch.drawnix' -> 'Renamed-Arch.drawnix') and same-name no-op succeed with 200
    const caseRenameRes = await h.request('POST', '/drawnix/api/rename', {
      body: { oldPath: renameRes.json.newPath, newName: 'Renamed-Arch.drawnix' },
    })
    assert.equal(caseRenameRes.statusCode, 200)
    assert.equal(caseRenameRes.json.name, 'Renamed-Arch.drawnix')

    const noopRenameRes = await h.request('POST', '/drawnix/api/rename', {
      body: { oldPath: caseRenameRes.json.newPath, newName: 'Renamed-Arch.drawnix' },
    })
    assert.equal(noopRenameRes.statusCode, 200)

    // 7. Directory ending in .drawnix returns 404 (not 500 EISDIR) on /file, /rename, /delete
    const dirBoard = join(wbDir, 'folder.drawnix')
    mkdirSync(dirBoard)
    assert.equal((await h.request('GET', `/drawnix/api/file?path=${encodeURIComponent(dirBoard)}`)).statusCode, 404)
    assert.equal((await h.request('POST', '/drawnix/api/delete', { body: { path: dirBoard } })).statusCode, 404)
    assert.equal((await h.request('POST', '/drawnix/api/rename', { body: { oldPath: dirBoard, newName: 'x.drawnix' } })).statusCode, 404)

    // 8. Static serving: directory -> 404 (not 500 EISDIR), malformed URI -> 400 (not unhandled URIError)
    assert.equal((await h.request('GET', '/drawnix/assets')).statusCode, 404)
    assert.equal((await h.request('GET', '/drawnix/%E0%A4%A')).statusCode, 400)
  } finally {
    h.cleanup()
    rmSync(base, { recursive: true, force: true })
  }
})

test('getWorkspaces never exposes $HOME or ~/.dsh internal cwd when workspaceRegistry is empty', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-wb-cwd-'))
  const fakeHome = join(base, 'home')
  const dshProfileDir = join(fakeHome, '.dsh', 'profiles', 'desktop')
  const wbDir = join(fakeHome, '.dsh', 'whiteboards')
  mkdirSync(dshProfileDir, { recursive: true })
  mkdirSync(wbDir, { recursive: true })

  const prevHome = process.env.HOME
  const origCwd = process.cwd()
  process.env.HOME = fakeHome
  process.chdir(dshProfileDir)
  const h = createHarness({ whiteboardDir: wbDir, workspaces: [] })
  try {
    const wsRes = await h.request('GET', '/drawnix/api/workspace')
    assert.equal(wsRes.statusCode, 200)
    assert.deepEqual(wsRes.json.workspaces, [])
  } finally {
    process.chdir(origCwd)
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    h.cleanup()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Agent tools enforce path & leaf sanitization, fix Users/ heuristic, serialize mindmap schema, and route OPEN_BOARD sessionId', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-wb-tools-'))
  const wbDir = join(base, 'library')
  const wsDir = join(base, 'workspace')
  mkdirSync(wbDir, { recursive: true })
  mkdirSync(wsDir, { recursive: true })

  const h = createHarness({
    whiteboardDir: wbDir,
    workspaces: [{ id: 'ws', path: wsDir, title: 'WS' }],
  })

  try {
    const mindTool = h.registeredTools.get('whiteboard_create_mindmap')
    const flowTool = h.registeredTools.get('whiteboard_create_flowchart')
    const openTool = h.registeredTools.get('whiteboard_open_board')
    assert.ok(mindTool && flowTool && openTool)

    // Mindmap JSON schema must be non-circular (dsh-tools checkSchemaNode rejects circular objects)
    assert.doesNotThrow(() => JSON.stringify(mindTool.parameters))

    // Connect an SSE listener to inspect OPEN_BOARD broadcasts
    const sseEvents = []
    const origWrite = Buffer.from
    const sseConn = await h.request('GET', '/drawnix/api/events')
    assert.equal(sseConn.statusCode, 200)
    const origResWrite = sseConn.res.write.bind(sseConn.res)
    sseConn.res.write = (chunk) => {
      origResWrite(chunk)
      const s = String(chunk)
      const m = s.match(/^event:\s*(\S+)\ndata:\s*(.+)\n\n$/s)
      if (m) sseEvents.push({ event: m[1], data: JSON.parse(m[2]) })
    }
    void origWrite

    // Relative path 'Users/arch.drawnix' must stay relative inside whiteboardDir (NOT misclassified as /Users/arch.drawnix!)
    const flowOut = await flowTool.execute(
      {
        filePath: 'Users/arch.DRAWNIX',
        title: '"><img src=x onerror=alert(1)>',
        nodes: [
          { id: 'a', label: 'Gateway 🚀', category: 'gateway' },
          { id: 'a', label: 'Duplicate ignored', category: 'service' },
          { id: 'b', label: 'Service', category: 'service' },
        ],
        edges: [
          { from: 'a', to: 'a', label: 'self-loop skipped' },
          { from: 'a', to: 'b', label: 'RPC' },
        ],
      },
      {
        agent: {
          session: {
            header: { id: 'sub-99', origin: 'subagent', parentSession: 'parent-session-42', cwd: wsDir },
          },
        },
      },
    )
    assert.equal(flowOut.success, true)
    assert.equal(flowOut.absolutePath, join(wbDir, 'Users', 'arch.DRAWNIX'))
    assert.equal(existsSync(flowOut.absolutePath), true)
    // Duplicate node 'a' and self-loop edge 'a->a' were filtered out of emitted counts!
    assert.equal(flowOut.nodeCount, 2)
    assert.equal(flowOut.edgeCount, 1)
    assert.equal(sseEvents.length >= 1, true)
    // Subagent tool call routes OPEN_BOARD to parentSession!
    assert.equal(sseEvents[0].data.sessionId, 'parent-session-42')

    // Unauthorized path '/etc/evil<script>.drawnix' downgrades to whiteboardDir with sanitized leaf name
    const mindOut = await mindTool.execute(
      {
        filePath: '/etc/evil<script>.drawnix',
        root: { text: 'Root', children: [{ topic: 'Child via topic alias' }] },
      },
      { agent: { session: { header: { id: 'sess-main', cwd: wsDir } } } },
    )
    assert.equal(mindOut.success, true)
    assert.equal(mindOut.absolutePath, join(wbDir, 'evil_script_.drawnix'))

    // Runtime validation rejects malformed tool arguments cleanly
    await assert.rejects(() => mindTool.execute({ root: null }, {}), /生成思维导图失败/)
    await assert.rejects(() => flowTool.execute({ nodes: 'bad', edges: [] }, {}), /生成架构图失败/)
    await assert.rejects(() => openTool.execute({ filePath: '' }, {}), /缺少有效的 filePath/)
  } finally {
    h.cleanup()
    rmSync(base, { recursive: true, force: true })
  }
})
