import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { generateMindmap } from '../src/generator/mindmap.js'
import { generateFlowchart } from '../src/generator/flowchart.js'
import { resolveNodeTheme } from '../src/generator/theme.js'

const here = dirname(fileURLToPath(import.meta.url))
const htmlPath = resolve(here, '../dist-web/index.html')
const clientBundlePath = resolve(here, '../lib/client.js')
const requireFromTest = createRequire(import.meta.url)

function loadBundledClient() {
  const code = readFileSync(clientBundlePath, 'utf8')
  let loadedSpec = null
  const mockWindow = {
    location: { origin: 'http://127.0.0.1:4321' },
    __ModuleLoader__: {
      load(spec) {
        loadedSpec = spec
      },
    },
  }
  new Function('window', code)(mockWindow)
  assert.ok(loadedSpec, 'Expected lib/client.js to register with window.__ModuleLoader__.load')
  assert.equal(loadedSpec.id, '@kewen/dsh-whiteboard-plus')
  return { clientWin: mockWindow, mod: loadedSpec.factory((m) => requireFromTest(m)) }
}

const {
  clientWin,
  mod: {
    parseFileAddress,
    toDshResourceAddress,
    bindWhiteboardIframeTheme,
    GuideArtworkWhiteboard,
    OpenInDrawnixAction,
    WhiteboardFilePicker,
    inject: clientInject,
    apply: applyClient,
  },
} = loadBundledClient()

test('generateMindmap handles cyclic references, deep nesting (>32), and null options without crashing', () => {
  assert.doesNotThrow(() => generateMindmap(null))

  const cyclicRoot = { text: 'Center', children: [] }
  const child = { text: 'Branch', children: [cyclicRoot] }
  cyclicRoot.children.push(child)
  const cyclicRes = generateMindmap({ root: cyclicRoot })
  assert.equal(cyclicRes.type, 'drawnix')
  assert.equal(cyclicRes.children.length, 1)

  // Build depth-60 chain -> truncated cleanly at MAX_MINDMAP_DEPTH without RangeError
  let cur = { text: 'Leaf' }
  for (let i = 0; i < 60; i++) {
    cur = { text: `Level-${i}`, children: [cur] }
  }
  const deepRes = generateMindmap({ root: cur })
  assert.equal(deepRes.children.length, 1)
})

test('generateFlowchart and resolveNodeTheme handle duplicate IDs, self-loops, arrow-like IDs, emoji widths, and malformed inputs', () => {
  assert.doesNotThrow(() => resolveNodeTheme(null))
  assert.doesNotThrow(() => resolveNodeTheme({ label: 12345, category: null }))

  const board = generateFlowchart({
    title: '🚀 Microservice Flow',
    direction: 'LR',
    nodes: [
      null,
      { id: 'a->b', label: 'Gateway 🚀🚀🚀' },
      { id: 'a->b', label: 'Duplicate ID' },
      { id: 'c', label: 'DB', category: 'database' },
    ],
    edges: [
      null,
      { from: 'a->b', to: 'a->b', label: 'self' },
      { from: 'a->b', to: 'c', label: 'SQL' },
      { from: 'c', to: 'a->b', label: 'back-edge' },
    ],
  })

  const geos = board.children.filter((el) => el.type === 'geometry' && el.shape !== 'text')
  const arrows = board.children.filter((el) => el.type === 'arrow-line')
  assert.equal(geos.length, 2)
  assert.equal(arrows.length, 2)
})

test('parseFileAddress, toDshResourceAddress, and bundled client module exports work cleanly', () => {
  assert.deepEqual(Array.from(clientInject), ['slots'])
  assert.equal(typeof applyClient, 'function')

  assert.deepEqual(
    parseFileAddress('C:\\Users\\alice\\arch.drawnix'),
    { path: 'C:\\Users\\alice\\arch.drawnix' },
  )
  assert.deepEqual(
    parseFileAddress('dsh-resource://file/session/sess-1/sub/100%25_flow.drawnix'),
    { sessionId: 'sess-1', path: 'sub/100%_flow.drawnix' },
  )
  const uri = toDshResourceAddress('/Users/kewen/100% coverage.drawnix')
  assert.equal(uri, 'dsh-resource://file/absolute/Users/kewen/100%25%20coverage.drawnix')
  assert.deepEqual(parseFileAddress(uri), { path: '/Users/kewen/100% coverage.drawnix' })
})

test('Host save bridge chains mtime within same scopeKey while preserving 409 conflict isolation across tabs', async () => {
  const prevFetch = globalThis.fetch
  const sentMtimes = []
  let serverMtime = 1000
  const disposers = []

  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body)
    sentMtimes.push({ scope: sentMtimes.length, mtime: body.mtime })
    if (typeof body.mtime === 'number' && Math.abs(serverMtime - body.mtime) > 1000) {
      return { ok: false, status: 409, json: async () => ({ error: 'Conflict', conflict: true }) }
    }
    serverMtime += 4000
    return { ok: true, status: 200, json: async () => ({ success: true, path: body.path, mtime: serverMtime }) }
  }

  try {
    applyClient({
      slots: { inject() {}, register: () => () => {} },
      inject() {},
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
    })
    const hostSave = clientWin.__dshWhiteboardHostSave
    assert.equal(typeof hostSave, 'function')

    // Tab 1 (scope 'tab1#1') saves twice back-to-back starting from mtime 1000 -> second save chains 5000!
    const [r1, r2] = await Promise.all([
      hostSave('/wb/A.drawnix', { children: [{ id: '1' }] }, 1000, undefined, 'tab1#1'),
      hostSave('/wb/A.drawnix', { children: [{ id: '2' }] }, 1000, undefined, 'tab1#1'),
    ])
    assert.equal(r1.mtime, 5000)
    assert.equal(r2.mtime, 9000)
    assert.equal(sentMtimes[0].mtime, 1000)
    assert.equal(sentMtimes[1].mtime, 5000)

    // Stale Tab 2 (scope 'tab2#1') still holding baseline mtime 1000 MUST NOT inherit 9000 -> properly gets 409!
    await assert.rejects(
      () => hostSave('/wb/A.drawnix', { children: [{ id: 'stale' }] }, 1000, undefined, 'tab2#1'),
      (err) => err && err.status === 409,
    )
  } finally {
    for (const d of disposers) d()
    globalThis.fetch = prevFetch
  }
})

test('dist-web/index.html inline scripts parse cleanly, remove blocking <head> indexedDB.open, and neutralize DOM XSS & cold-start races', async () => {
  const html = readFileSync(htmlPath, 'utf8')
  const inlineScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  assert.equal(inlineScripts.length, 2, 'Expected exactly 2 inline <script> blocks in dist-web/index.html')

  // Syntax check both inline scripts via V8 vm.Script
  for (const code of inlineScripts) {
    assert.doesNotThrow(() => new vm.Script(code))
  }

  const [headScript, bodyScript] = inlineScripts
  // Head script must NOT call indexedDB.open (which caused v1 -> v2 onblocked blank screen)
  assert.equal(headScript.includes('indexedDB.open'), false)
  // Head script must preserve 0.2.19 syncBoardTheme invariant (no board.applyTheme per-node rewrite)
  assert.equal(headScript.includes('applyTheme('), true)
  assert.equal(headScript.includes('board.applyTheme'), false)
  assert.equal(headScript.includes('__dshIsHostSyncingTheme'), true)

  // Execute bodyScript inside a minimal DOM + fetch sandbox to verify XSS immunity, cold-start guard, and undoable clear
  function makeElem(tag, id = '') {
    const listeners = {}
    const classes = new Set()
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      className: '',
      textContent: '',
      title: '',
      value: '',
      disabled: false,
      style: {},
      dataset: {},
      parentNode: null,
      children: [],
      nextElementSibling: null,
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        contains: (c) => classes.has(c),
        toggle: (c) => (classes.has(c) ? classes.delete(c) : classes.add(c)),
      },
      appendChild(child) {
        if (child.tagName === '#FRAGMENT') {
          for (const c of child.children) el.appendChild(c)
          child.children = []
          return child
        }
        child.parentNode = el
        el.children.push(child)
        return child
      },
      removeChild(child) {
        el.children = el.children.filter((c) => c !== child)
        child.parentNode = null
      },
      addEventListener(type, fn) {
        ;(listeners[type] ||= []).push(fn)
      },
      dispatch(type, evt = {}) {
        for (const fn of listeners[type] || []) fn({ stopPropagation() {}, preventDefault() {}, ...evt })
      },
      getBoundingClientRect: () => ({ top: 10, bottom: 30, left: 10, right: 90 }),
      focus() {},
      select() {},
      click() {},
    }
    let inner = ''
    let textVal = ''
    Object.defineProperty(el, 'textContent', {
      get: () => textVal,
      set: (v) => {
        textVal = String(v)
        inner = ''
        el.children = []
      },
    })
    Object.defineProperty(el, 'innerHTML', {
      get: () => inner,
      set: (v) => {
        inner = String(v)
        el.children = []
      },
    })
    return el
  }

  const elementsById = new Map()
  const ids = [
    'root', 'dsh-doc-switcher', 'dsh-doc-btn', 'dsh-doc-dropdown', 'dsh-doc-title',
    'dsh-doc-dot', 'dsh-doc-list', 'dsh-ws-title', 'dsh-ws-path', 'dsh-doc-refresh',
    'dsh-act-new', 'dsh-act-saveas', 'dsh-act-export', 'dsh-act-import', 'dsh-file-input',
    'dsh-modal-backdrop', 'dsh-modal-title', 'dsh-modal-input', 'dsh-modal-options',
    'dsh-modal-cancel', 'dsh-modal-confirm', 'dsh-act-rename', 'dsh-act-rename-text',
    'dsh-act-more', 'dsh-submenu-more', 'dsh-act-export-png', 'dsh-act-export-svg',
    'dsh-act-clear', 'dsh-clear-modal-backdrop', 'dsh-clear-modal-cancel', 'dsh-clear-modal-confirm',
    'dsh-act-delete', 'dsh-delete-modal-backdrop', 'dsh-delete-target-name',
    'dsh-delete-modal-cancel', 'dsh-delete-modal-confirm', 'dsh-doc-slot',
  ]
  for (const id of ids) elementsById.set(id, makeElem('div', id))

  const xssName = '100% "><img src=x onerror=alert(1)>.drawnix'
  const xssPath = `/Users/test/.dsh/whiteboards/${xssName}`
  const saveCalls = []
  let fileFetchCount = 0
  const storage = new Map()
  const winListeners = {}

  const sandboxWindow = {
    location: { search: '?theme=dark&tabId=tab-alpha', origin: 'http://127.0.0.1:4321' },
    innerWidth: 1200,
    innerHeight: 800,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    addEventListener(type, fn) {
      ;(winListeners[type] ||= []).push(fn)
    },
    postMessage() {},
    __dshComputeEffectiveTheme: () => 'dark',
    __dshSyncBoardTheme: () => {},
  }
  // Simulate embedded in parent host with host save bridge
  const hostMessages = []
  sandboxWindow.parent = {
    postMessage(msg) { hostMessages.push(msg) },
    __dshWhiteboardNoteMtime() {},
    __dshWhiteboardHostSave(path, content, mtime, ws) {
      saveCalls.push({ path, content, mtime, ws })
      return Promise.resolve({ success: true, path, mtime: 2000 })
    },
  }

  const sandbox = {
    window: sandboxWindow,
    localStorage: sandboxWindow.localStorage,
    URLSearchParams,
    MutationObserver: class { observe() {} disconnect() {} },
    document: {
      readyState: 'complete',
      body: makeElem('body'),
      documentElement: { getAttribute: () => 'dark' },
      getElementById: (id) => elementsById.get(id) || null,
      getElementsByName: () => [],
      querySelector: () => null,
      createElement: (tag) => makeElem(tag),
      createDocumentFragment: () => makeElem('#FRAGMENT'),
      addEventListener() {},
    },
    fetch(url) {
      if (url === '/drawnix/api/workspace') {
        return Promise.resolve({
          ok: true,
          json: async () => ({ current: { title: '我的白板库', displayPath: '~/.dsh/whiteboards', path: '/Users/test/.dsh/whiteboards' } }),
        })
      }
      if (url === '/drawnix/api/files') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            files: [{ name: xssName, path: xssPath, relativePath: xssName, size: 12, mtime: 1000 }],
          }),
        })
      }
      if (url.startsWith('/drawnix/api/file?')) {
        fileFetchCount += 1
        const reqPath = new URL(url, 'http://x').searchParams.get('path') || xssPath
        const reqName = reqPath.split('/').pop() || xssName
        return Promise.resolve({
          ok: true,
          json: async () => ({
            name: reqName,
            path: reqPath,
            mtime: 1000,
            content: { children: [{ id: 'fresh-disk-node' }], operations: [{ type: 'stale' }], selection: ['x'] },
          }),
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    console,
    Promise,
    Object,
    Array,
    JSON,
    String,
    Number,
    Boolean,
    Error,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
  }

  vm.runInNewContext(bodyScript, sandbox)

  // Host receives DSH_WHITEBOARD_READY and dispatches DSH_OPEN_WHITEBOARD_FILE with '%' and XSS payload in name
  assert.equal(hostMessages.some((m) => m.type === 'DSH_WHITEBOARD_READY'), true)
  for (const fn of winListeners.message || []) {
    fn({
      source: sandboxWindow.parent,
      data: { type: 'DSH_OPEN_WHITEBOARD_FILE', path: xssPath, seq: 1 },
    })
  }

  await new Promise((r) => setTimeout(r, 80))

  // 0. Startup handshake + list refresh fetched /drawnix/api/file exactly ONCE (no 3x-4x cascade!)
  assert.equal(fileFetchCount, 1)

  // 1. Verify XSS payload was rendered via textContent & dataset.path (zero <img> tags, % filename caused zero URIError)
  const listEl = elementsById.get('dsh-doc-list')
  assert.equal(listEl.children.length, 1)
  const itemEl = listEl.children[0]
  assert.equal(itemEl.dataset.path, xssPath)
  const titleSpan = itemEl.children[0].children[0]
  assert.equal(titleSpan.textContent, xssName)
  assert.equal(titleSpan.innerHTML.includes('<img'), false)

  // 2. Cold-start guard: before __dshOnBoardInit runs, a spurious Drawnix onChange from stale localforage MUST NOT save!
  sandboxWindow.__dshOnCanvasChange({ children: [{ id: 'stale-idb-node' }], operations: [{ type: 'insert_node' }] })
  assert.equal(saveCalls.length, 0)

  // 3. Simulate Drawnix finishing localforage read and mounting board -> consumes fresh disk content & unlocks saves
  let loadBoardCallCount = 0
  let loadedOntoBoard = null
  sandboxWindow.__dshGetBoardData = () => loadedOntoBoard
  sandboxWindow.__dshLoadBoardData = (data) => {
    loadBoardCallCount += 1
    loadedOntoBoard = data
  }
  const deletedFragments = []
  sandboxWindow.__dshBoard = {
    children: [{ id: 'fresh-disk-node' }],
    deleteFragment(frag) { deletedFragments.push(frag) },
  }
  sandboxWindow.__dshOnBoardInit(sandboxWindow.__dshBoard)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(loadedOntoBoard.children[0].id, 'fresh-disk-node')
  assert.equal(loadBoardCallCount, 1)

  // 3b. Switching to a different file with IDENTICAL children (e.g. duplicated board) MUST remount to clear undo stack,
  //     and switching back to xssPath cleanly works!
  //     Also verify #dsh-doc-switcher re-attaches to the NEW live #dsh-doc-slot after React detaches the old slot
  //     (regression for board picker disappearing after creating/switching whiteboards).
  const initialSlot = elementsById.get('dsh-doc-slot')
  const switcherEl = elementsById.get('dsh-doc-switcher')
  assert.equal(switcherEl.parentNode, initialSlot)

  const remountedSlot = makeElem('div', 'dsh-doc-slot')
  elementsById.set('dsh-doc-slot', remountedSlot)
  // switcherEl is still parked inside detached initialSlot (whose .id is still 'dsh-doc-slot')
  assert.equal(switcherEl.parentNode, initialSlot)
  assert.equal(switcherEl.parentNode.id, 'dsh-doc-slot')
  sandboxWindow.__dshMountDocSwitcher()
  assert.equal(switcherEl.parentNode, remountedSlot, 'Switcher must move into the new live #dsh-doc-slot after board remount')
  assert.equal(remountedSlot.children.includes(switcherEl), true)

  const copyPath = '/Users/test/.dsh/whiteboards/copy.drawnix'
  for (const fn of winListeners.message || []) {
    fn({ source: sandboxWindow.parent, data: { type: 'DSH_OPEN_WHITEBOARD_FILE', path: copyPath, seq: 2 } })
  }
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(loadBoardCallCount, 2)
  for (const fn of winListeners.message || []) {
    fn({ source: sandboxWindow.parent, data: { type: 'DSH_OPEN_WHITEBOARD_FILE', path: xssPath, seq: 3 } })
  }
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(loadBoardCallCount, 3)

  // 4. Pure set_selection / set_viewport operations do NOT dirty or trigger auto-save
  sandboxWindow.__dshOnCanvasChange({
    children: [{ id: 'fresh-disk-node', edited: true }],
    operations: [{ type: 'set_selection' }, { type: 'set_viewport' }],
    selection: ['fresh-disk-node'],
  })
  assert.equal(sandboxWindow.__dshTakePendingSave(), null)

  // 5. Real edit strips transient operations/selection when taken by host on unmount
  sandboxWindow.__dshOnCanvasChange({
    children: [{ id: 'user-added-node' }],
    operations: [{ type: 'insert_node' }],
    selection: ['user-added-node'],
    viewport: { zoom: 1.25 },
  })
  const taken = sandboxWindow.__dshTakePendingSave()
  assert.ok(taken)
  assert.equal(taken.path, xssPath)
  assert.equal(taken.mtime, 1000)
  assert.equal(typeof taken.scopeKey, 'string')
  assert.equal(taken.scopeKey.length > 0, true)
  assert.equal('operations' in taken.content, false)
  assert.equal('selection' in taken.content, false)
  assert.deepEqual(taken.content.children, [{ id: 'user-added-node' }])

  // 6. Tab storage isolation: tabId='tab-alpha' only wrote dsh_drawnix_tab_tab-alpha, NOT global dsh_drawnix_active_file
  assert.equal(storage.get('dsh_drawnix_tab_tab-alpha'), xssPath)
  assert.equal(storage.has('dsh_drawnix_active_file'), false)

  // 7. Clear Canvas uses board.deleteFragment to preserve Cmd+Z undo history
  elementsById.get('dsh-clear-modal-confirm').dispatch('click')
  assert.equal(deletedFragments.length, 1)
  assert.deepEqual(deletedFragments[0], [{ id: 'fresh-disk-node' }])

  // 8. Verify headScript always follows host theme (clears stale manual override), bundle omits dshThemeItem from menu,
  //    and syncBoardTheme keeps __dshIsHostSyncingTheme=true across Plait's microtask onChange!
  const bundleJs = readFileSync(resolve(here, '../dist-web/assets/index-BaGinv3h.js'), 'utf8')
  assert.equal(bundleJs.includes('children:[(0,V.jsx)(dshThemeItem,{}),'), false)
  assert.equal(headScript.includes('__setThemeMode'), false)

  let flagDuringPlaitMicrotask = null
  storage.set('dsh_drawnix_theme_mode', 'dark')
  const headWindow = {
    location: { search: '?theme=light', origin: 'http://127.0.0.1:4321' },
    localStorage: sandboxWindow.localStorage,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    dispatchEvent() {},
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail } },
    __dshBoard: {
      theme: { themeColorMode: 'default' },
      apply() {
        Promise.resolve().then(() => {
          flagDuringPlaitMicrotask = headWindow.__dshIsHostSyncingTheme
        })
      },
    },
  }
  vm.runInNewContext(headScript, {
    window: headWindow,
    localStorage: headWindow.localStorage,
    URLSearchParams,
    CustomEvent: headWindow.CustomEvent,
    document: {
      documentElement: { setAttribute() {}, style: {} },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    Promise,
    console,
  })
  assert.equal(headWindow.__dshComputeEffectiveTheme(), 'light')
  assert.equal(storage.has('dsh_drawnix_theme_mode'), false)
  headWindow.__dshSyncBoardTheme('dark')
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(flagDuringPlaitMicrotask, true)
  assert.equal(headWindow.__dshIsHostSyncingTheme, false)
})

test('dist-web/index.html guards modal double-submit and recovers cleanly from stale cached 404 on startup', async () => {
  const html = readFileSync(htmlPath, 'utf8')
  const [, bodyScript] = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])

  function makeElem(tag, id = '') {
    const listeners = {}
    const classes = new Set()
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      className: '',
      title: '',
      value: '',
      disabled: false,
      style: {},
      dataset: {},
      parentNode: null,
      children: [],
      nextElementSibling: null,
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        contains: (c) => classes.has(c),
        toggle: (c) => (classes.has(c) ? classes.delete(c) : classes.add(c)),
      },
      appendChild(child) {
        if (child.tagName === '#FRAGMENT') {
          for (const c of child.children) el.appendChild(c)
          child.children = []
          return child
        }
        child.parentNode = el
        el.children.push(child)
        return child
      },
      addEventListener(type, fn) { ;(listeners[type] ||= []).push(fn) },
      dispatch(type, evt = {}) {
        for (const fn of listeners[type] || []) fn({ stopPropagation() {}, preventDefault() {}, ...evt })
      },
      getBoundingClientRect: () => ({ top: 10, bottom: 30, left: 10, right: 90 }),
      focus() {},
      select() {},
      click() {},
    }
    let textVal = ''
    Object.defineProperty(el, 'textContent', {
      get: () => textVal,
      set: (v) => { textVal = String(v); el.children = [] },
    })
    return el
  }

  const elementsById = new Map()
  for (const id of [
    'root', 'dsh-doc-switcher', 'dsh-doc-btn', 'dsh-doc-dropdown', 'dsh-doc-title',
    'dsh-doc-dot', 'dsh-doc-list', 'dsh-ws-title', 'dsh-ws-path', 'dsh-doc-refresh',
    'dsh-act-new', 'dsh-act-saveas', 'dsh-act-export', 'dsh-act-import', 'dsh-file-input',
    'dsh-modal-backdrop', 'dsh-modal-title', 'dsh-modal-input', 'dsh-modal-options',
    'dsh-modal-cancel', 'dsh-modal-confirm', 'dsh-act-rename', 'dsh-act-rename-text',
    'dsh-act-more', 'dsh-submenu-more', 'dsh-act-export-png', 'dsh-act-export-svg',
    'dsh-act-clear', 'dsh-clear-modal-backdrop', 'dsh-clear-modal-cancel', 'dsh-clear-modal-confirm',
    'dsh-act-delete', 'dsh-delete-modal-backdrop', 'dsh-delete-target-name',
    'dsh-delete-modal-cancel', 'dsh-delete-modal-confirm', 'dsh-doc-slot',
  ]) elementsById.set(id, makeElem('div', id))

  const livePath = '/Users/test/.dsh/whiteboards/live.drawnix'
  const deletedPath = '/Users/test/.dsh/whiteboards/deleted.drawnix'
  const createdPath = '/Users/test/.dsh/whiteboards/newboard.drawnix'
  let createCalls = 0
  let resolveCreateFetch = null
  const storage = new Map([['dsh_drawnix_tab_tab-beta', deletedPath]])
  const winListeners = {}
  const sandboxWindow = {
    location: { search: '?theme=dark&tabId=tab-beta', origin: 'http://127.0.0.1:4321' },
    innerWidth: 1200,
    innerHeight: 800,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    addEventListener(type, fn) { ;(winListeners[type] ||= []).push(fn) },
    postMessage() {},
    parent: { postMessage() {} },
    __dshComputeEffectiveTheme: () => 'dark',
    __dshSyncBoardTheme: () => {},
  }

  vm.runInNewContext(bodyScript, {
    window: sandboxWindow,
    localStorage: sandboxWindow.localStorage,
    URLSearchParams,
    MutationObserver: class { observe() {} disconnect() {} },
    document: {
      readyState: 'complete',
      body: makeElem('body'),
      documentElement: { getAttribute: () => 'dark' },
      getElementById: (id) => elementsById.get(id) || null,
      getElementsByName: () => [],
      querySelector: () => null,
      createElement: (tag) => makeElem(tag),
      createDocumentFragment: () => makeElem('#FRAGMENT'),
      addEventListener() {},
    },
    fetch(url) {
      if (url === '/drawnix/api/workspace') {
        return Promise.resolve({ ok: true, json: async () => ({ current: { title: '我的白板库', displayPath: '~/.dsh/whiteboards', path: '/Users/test/.dsh/whiteboards' } }) })
      }
      if (url === '/drawnix/api/files') {
        return Promise.resolve({ ok: true, json: async () => ({ files: [{ name: 'live.drawnix', path: livePath, relativePath: 'live.drawnix' }] }) })
      }
      if (url.startsWith('/drawnix/api/file?')) {
        const reqPath = new URL(url, 'http://x').searchParams.get('path')
        if (reqPath === deletedPath) {
          return Promise.resolve({ ok: false, status: 404, json: async () => ({ error: 'File not found' }) })
        }
        return Promise.resolve({ ok: true, json: async () => ({ name: reqPath.split('/').pop(), path: reqPath, mtime: 1000, content: { children: [] } }) })
      }
      if (url === '/drawnix/api/create') {
        createCalls += 1
        return new Promise((r) => {
          resolveCreateFetch = () => r({ ok: true, status: 200, json: async () => ({ success: true, path: createdPath, name: 'newboard.drawnix', mtime: 2000 }) })
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    },
    alert() { throw new Error('Unexpected alert during test') },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    console,
    Promise,
    Object,
    Array,
    JSON,
    String,
    Number,
    Boolean,
    Error,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
  })

  // 1. Stale cached path returning 404 on startup falls back cleanly to live.drawnix (not stuck at 加载失败)
  for (const fn of winListeners.message || []) {
    fn({ source: sandboxWindow.parent, data: { type: 'DSH_OPEN_WHITEBOARD_FILE', path: deletedPath, fromCache: true, seq: 1 } })
  }
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(elementsById.get('dsh-doc-title').textContent, 'live.drawnix')
  assert.equal(storage.get('dsh_drawnix_tab_tab-beta'), livePath)

  // 2. Rapid double-click on modal confirm sends only ONE /drawnix/api/create request
  elementsById.get('dsh-act-new').dispatch('click')
  elementsById.get('dsh-modal-input').value = 'newboard'
  elementsById.get('dsh-modal-confirm').dispatch('click')
  elementsById.get('dsh-modal-confirm').dispatch('click')
  assert.equal(createCalls, 1)
  assert.equal(elementsById.get('dsh-modal-confirm').disabled, true)
  resolveCreateFetch()
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(elementsById.get('dsh-modal-confirm').disabled, false)
  assert.equal(elementsById.get('dsh-doc-title').textContent, 'newboard.drawnix')
})

test('Bundled lib/client.js inlines @kewen/dsh-ui with zero external refs, links dsh-ui.css before dsh-design-system.css, and disposes styles idempotently', () => {
  const bundleCode = readFileSync(clientBundlePath, 'utf8')
  assert.equal(
    /\brequire\s*\(\s*['"]@kewen\/dsh-ui(?:\/[^'"]*)?['"]\s*\)/.test(bundleCode),
    false,
    'lib/client.js must not contain external require("@kewen/dsh-ui")',
  )
  assert.equal(
    /\bfrom\s+['"]@kewen\/dsh-ui(?:\/[^'"]*)?['"]/.test(bundleCode),
    false,
    'lib/client.js must not contain external import from "@kewen/dsh-ui"',
  )

  const copiedDshUiCssPath = resolve(here, '../dist-web/assets/dsh-ui.css')
  const sourceDshUiCssPath = resolve(here, '../../packages/dsh-ui/dist/dsh-ui.css')
  const copiedCss = readFileSync(copiedDshUiCssPath, 'utf8')
  const sourceCss = readFileSync(sourceDshUiCssPath, 'utf8')
  assert.equal(copiedCss, sourceCss, 'dist-web/assets/dsh-ui.css must match packages/dsh-ui/dist/dsh-ui.css')

  const html = readFileSync(htmlPath, 'utf8')
  const uiLinkIdx = html.indexOf('assets/dsh-ui.css')
  const skinLinkIdx = html.indexOf('assets/dsh-design-system.css')
  assert.ok(uiLinkIdx > 0, 'dist-web/index.html must link assets/dsh-ui.css')
  assert.ok(skinLinkIdx > uiLinkIdx, 'assets/dsh-ui.css must be linked before assets/dsh-design-system.css')

  assert.equal(typeof bindWhiteboardIframeTheme, 'function')
  assert.equal(typeof GuideArtworkWhiteboard, 'function')
  assert.equal(typeof OpenInDrawnixAction, 'function')
  assert.equal(typeof WhiteboardFilePicker, 'function')

  // Verify mountDshUiStyles + injectPluginStyles mount into document.head and dispose idempotently
  const prevDoc = globalThis.document
  const headChildren = []
  const makeStyleNode = () => {
    const attrs = new Map()
    const node = {
      tagName: 'STYLE',
      textContent: '',
      dataset: {},
      setAttribute(k, v) { attrs.set(k, String(v)) },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null },
      remove() {
        const idx = headChildren.indexOf(node)
        if (idx >= 0) headChildren.splice(idx, 1)
      },
    }
    return node
  }
  globalThis.document = {
    head: {
      children: headChildren,
      appendChild(n) {
        headChildren.push(n)
        return n
      },
    },
    createElement(tag) {
      assert.equal(tag, 'style')
      return makeStyleNode()
    },
  }

  const disposers = []
  try {
    applyClient({
      slots: { inject() {}, register: () => () => {} },
      inject() {},
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
    })
    assert.equal(
      headChildren.some((n) => n.getAttribute('data-plugin-css') === '@kewen/dsh-whiteboard-plus'),
      true,
      'Expected plugin style tag for @kewen/dsh-whiteboard-plus',
    )
    const expectedDshUiVersion = JSON.parse(
      readFileSync(resolve(here, '../../packages/dsh-ui/package.json'), 'utf8'),
    ).version
    assert.equal(
      headChildren.some((n) => n.getAttribute('data-dsh-ui') === 'tokens' && n.getAttribute('data-ver') === expectedDshUiVersion),
      true,
      `Expected shared @kewen/dsh-ui v${expectedDshUiVersion} style blocks`,
    )

    // Dispose twice to verify full idempotency
    for (const d of disposers) d()
    for (const d of disposers) d()
    assert.equal(headChildren.length, 0, 'All mounted style tags must be removed after disposal')
  } finally {
    globalThis.document = prevDoc
  }
})

test('syncHostThemeToIframe via bindWhiteboardIframeTheme live-syncs data-hs-active, --dsh-corner-shape, --dsw-* vars, and dark theme', () => {
  function makeStyleBag(initial = {}) {
    const map = new Map(Object.entries(initial))
    return {
      colorScheme: '',
      setProperty(k, v) { map.set(k, String(v)) },
      removeProperty(k) { map.delete(k) },
      getPropertyValue(k) { return map.get(k) || '' },
    }
  }

  const observerRecords = []
  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.disconnected = false
      this.targets = []
      observerRecords.push(this)
    }
    observe(target) {
      this.targets.push(target)
    }
    disconnect() {
      this.disconnected = true
    }
    trigger() {
      if (!this.disconnected) this.cb([])
    }
  }

  function makeAttrNode(initialAttrs = {}, initialStyles = {}) {
    const attrs = new Map(Object.entries(initialAttrs))
    const style = makeStyleBag(initialStyles)
    return {
      dataset: {},
      style,
      setAttribute(k, v) {
        attrs.set(k, String(v))
        for (const obs of observerRecords) {
          if (obs.targets.includes(this)) obs.trigger()
        }
      },
      removeAttribute(k) {
        attrs.delete(k)
        for (const obs of observerRecords) {
          if (obs.targets.includes(this)) obs.trigger()
        }
      },
      hasAttribute(k) { return attrs.has(k) },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null },
      closest: () => null,
    }
  }

  const hostRoot = makeAttrNode({ 'data-theme': 'light', 'data-platform': 'darwin' }, { '--dsw-radius-md': '12px' })
  const hostBody = makeAttrNode({}, { '--dsw-alias-bg-base': '#ffffff', '--dsw-alias-state-business-primary': '#4176e6' })
  const hostWin = {
    MutationObserver: MockMutationObserver,
    getComputedStyle: (el) => el?.style || makeStyleBag(),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }
  const hostDoc = {
    documentElement: hostRoot,
    body: hostBody,
    defaultView: hostWin,
  }

  const childRoot = makeAttrNode()
  const childBody = makeAttrNode()
  const childDoc = {
    documentElement: childRoot,
    body: childBody,
  }

  const loadListeners = new Set()
  const iframe = {
    ownerDocument: hostDoc,
    contentDocument: childDoc,
    style: makeStyleBag(),
    closest: () => null,
    addEventListener(type, fn) { if (type === 'load') loadListeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'load') loadListeners.delete(fn) },
  }

  const dispose = bindWhiteboardIframeTheme(iframe)

  // 1. Initial sync mirrors light theme, --dsw-* tokens, and leaves data-hs-active / --dsh-corner-shape unset
  assert.equal(childRoot.hasAttribute('data-embed'), true)
  assert.equal(childRoot.getAttribute('data-theme'), 'light')
  assert.equal(childRoot.getAttribute('data-platform'), 'darwin')
  assert.equal(childRoot.hasAttribute('data-hs-active'), false)
  assert.equal(childRoot.style.getPropertyValue('--dsh-corner-shape'), '')
  assert.equal(childRoot.style.getPropertyValue('--dsw-alias-bg-base'), '#ffffff')
  assert.equal(childBody.hasAttribute('data-ds-dark-theme'), false)

  // 2. Host activates curvature dual-track (data-hs-active) + switches to dark mode (body[data-ds-dark-theme]) + palette sync
  hostBody.style.setProperty('--dsw-alias-bg-base', '#151517')
  hostRoot.setAttribute('data-hs-active', '')
  hostBody.setAttribute('data-ds-dark-theme', '')
  hostBody.setAttribute('data-hs-palette', 'classic')

  assert.equal(childRoot.hasAttribute('data-hs-active'), true)
  assert.equal(childRoot.style.getPropertyValue('--dsh-corner-shape'), 'round')
  assert.equal(childRoot.getAttribute('data-theme'), 'dark')
  assert.equal(childRoot.style.colorScheme, 'dark')
  assert.equal(childRoot.style.getPropertyValue('--dsw-alias-bg-base'), '#151517')
  assert.equal(childBody.hasAttribute('data-ds-dark-theme'), true)
  assert.equal(childBody.getAttribute('data-hs-palette'), 'classic')

  // 3. Host deactivates data-hs-active and returns to light mode
  hostRoot.removeAttribute('data-hs-active')
  hostBody.style.setProperty('--dsw-alias-bg-base', '#ffffff')
  hostBody.removeAttribute('data-ds-dark-theme')
  hostBody.removeAttribute('data-hs-palette')

  assert.equal(childRoot.hasAttribute('data-hs-active'), false)
  assert.equal(childRoot.style.getPropertyValue('--dsh-corner-shape'), '')
  assert.equal(childRoot.getAttribute('data-theme'), 'light')
  assert.equal(childBody.hasAttribute('data-ds-dark-theme'), false)
  assert.equal(childBody.hasAttribute('data-hs-palette'), false)

  // 4. Disposing cleans up MutationObserver and load listener
  dispose()
  assert.equal(loadListeners.size, 0)
  hostRoot.setAttribute('data-hs-active', '')
  assert.equal(childRoot.hasAttribute('data-hs-active'), false)
})

test('dist-web/assets/dsh-design-system.css and dsh-whiteboard-plus pass check-tokens gate, curvature dual-track, and hover guard', async () => {
  const { validateCssString, checkTargetDirectory } = await import('../../packages/dsh-ui/scripts/check-tokens.mjs')
  const skinPath = resolve(here, '../dist-web/assets/dsh-design-system.css')
  const skinCss = readFileSync(skinPath, 'utf8')

  const skinErrors = validateCssString(skinCss, {
    file: skinPath,
    whitelistColors: false,
  })
  assert.deepEqual(skinErrors, [])

  const targetRes = checkTargetDirectory(resolve(here, '..'))
  assert.equal(targetRes.skipped, false)
  assert.deepEqual(targetRes.errors, [])

  // Verify legacy Tailwind hexes and non-standard 6/10/14px radii are completely removed
  for (const forbidden of ['#3b82f6', '#2563eb', '#f8fafc', '#64748b', '#94a3b8']) {
    assert.equal(skinCss.toLowerCase().includes(forbidden), false, `Forbidden Tailwind color ${forbidden} in skin`)
  }
  assert.equal(/--dsw-radius-(?:sm|md|lg)\s*:\s*(?:6|10|14)px/.test(skinCss), false)

  // Verify @kewen/dsh-ui shared 2-tier glass, CTA/switch tokens, curvature dual-track, and dual dark selectors
  assert.equal(skinCss.includes('--dsh-capsule-surface-fill'), true)
  assert.equal(skinCss.includes('--dsh-menu-surface-fill'), true)
  assert.equal(skinCss.includes('--dsh-glass-shadow'), true)
  assert.equal(skinCss.includes('--dsh-cta-bg'), true)
  assert.equal(skinCss.includes('var(--dsh-corner-shape, var(--dsw-corner-shape, round))'), true)
  assert.equal(skinCss.includes('@media (hover: hover)'), true)
  assert.equal(skinCss.includes(':root[data-theme="dark"]'), true)
  assert.equal(skinCss.includes('body[data-ds-dark-theme]'), true)
  assert.equal(skinCss.includes('dsh-pulse'), false)
  assert.equal(/animation:[^;]*\binfinite\b/.test(skinCss), false)
  assert.equal(skinCss.includes('.drawnix .island::before'), true)
  assert.equal(skinCss.includes('.drawnix .menu::before'), true)
  assert.equal(skinCss.includes('.drawnix .dx-SelectContent::before'), true)
  assert.equal(skinCss.includes('.dsh-doc-dropdown::before'), true)
  assert.equal(skinCss.includes('.dsh-doc-submenu::before'), true)

  // Verify 1.00px icon constitution in dist-web/index.html (zero legacy 16x16 / 15x15 SVGs)
  const html = readFileSync(htmlPath, 'utf8')
  const svgTags = [...html.matchAll(/<svg\b[^>]*>/g)].map((m) => m[0])
  assert.ok(svgTags.length >= 19, `Expected >= 19 unified dsh-icon SVGs in dist-web/index.html, got ${svgTags.length}`)
  for (const tag of svgTags) {
    assert.ok(tag.includes('viewBox="0 0 24 24"'), `SVG must use 24x24 viewBox: ${tag}`)
    assert.ok(tag.includes('dsh-icon'), `SVG must carry dsh-icon class: ${tag}`)
    assert.ok(
      (tag.includes('width="14"') && tag.includes('stroke-width="1.7"'))
        || (tag.includes('width="16"') && tag.includes('stroke-width="1.5"')),
      `SVG must follow 1.00px desktop stroke scale (14→1.7, 16→1.5): ${tag}`,
    )
  }
  assert.equal(/\.drawnix\s+\*:focus-visible\s*\{[^}]*outline:\s*none/.test(skinCss), false, 'Must not suppress keyboard :focus-visible globally')
})
