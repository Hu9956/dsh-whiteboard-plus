import { useState, useRef, useEffect, useLayoutEffect, createElement } from 'react'
import {
  Button,
  CheckIcon,
  ChevronDownIcon,
  EmptyState,
  FolderIcon,
  LoadingState,
  MenuSurface,
  Modal,
  Toast,
  injectPluginStyles,
  mountDshUiStyles,
  syncHostThemeToIframe,
  type ToastData,
} from '@kewen/dsh-ui'

const DRAWNIX_ID = '@kewen/dsh-whiteboard-plus'
const LEGACY_DRAWNIX_ID = '@kewen/dsh-drawnix'
const DRAWNIX_KIND = 'drawnix'
/** 主区全局面板 id（和「扩展」「定时任务」同级，layout.selectPanel 用它切换） */
const WHITEBOARD_PANEL_ID = 'whiteboard'
/** 全局面板里的白板没有右侧栏 Tab，给它一个固定的身份，用来隔离它自己的「当前文件」记录 */
const PANEL_TAB_INFO = { tab: { id: 'whiteboard-panel' } }
const usePanelTabInfo = () => PANEL_TAB_INFO

const whiteboardClientCss = `
.dsh-wb-pane {
  width: 100%;
  height: 100%;
  position: relative;
  display: flex;
  flex-direction: column;
  background: var(--dsh-surface-canvas, var(--dsw-alias-bg-base));
  overflow: hidden;
}
.dsh-wb-iframe {
  width: 100%;
  height: 100%;
  border: 0;
  display: block;
  flex: 1;
  background: var(--dsh-surface-canvas, var(--dsw-alias-bg-base));
}
.dsh-wb-overlay {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--dsh-surface-canvas, var(--dsw-alias-bg-base));
}
.dsh-wb-overlay--loading {
  pointer-events: none;
}
.dsh-wb-tab-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: var(--dsh-text-md, 13px);
  color: inherit;
}
.dsh-wb-tab-title-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-wb-doc-actions {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: 6px;
}
.dsh-wb-picker-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 60;
  width: 264px;
  max-height: 320px;
}
.dsh-wb-picker-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  max-height: 232px;
  overflow-y: auto;
}
.dsh-wb-picker-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-wb-picker-check {
  flex: none;
  color: var(--dsw-alias-state-business-primary);
}
@media (hover: hover) {
  .dsh-wb-picker-item:hover {
    background: var(--dsh-subtle-fill-hover);
  }
}
.dsh-wb-picker-item[aria-current="true"] {
  background: var(--dsh-subtle-fill-active);
  font-weight: 500;
}
.dsh-wb-conflict-meta {
  margin-top: 8px;
  padding: 8px 12px;
  border-radius: var(--dsw-radius-sm, 8px);
  corner-shape: var(--dsh-corner-shape, var(--dsw-corner-shape, round));
  background: var(--dsh-surface-sunken);
  color: var(--dsw-alias-label-secondary);
  font-size: var(--dsh-text-sm, 12px);
  line-height: 1.5;
  word-break: break-all;
}
`

interface HostConflictNotice {
  filePath: string
  content: Record<string, unknown>
  workspace?: string | null
  scopeKey?: string | null
  message: string
}

let activeThemeSnapshotScheme: 'dark' | 'light' | null = null
let activeSessionsService: any = null
let toastSeq = 0
const activeWhiteboardPanes = new Set<(forcedTheme?: 'dark' | 'light') => void>()
const activeWhiteboardIframes = new Set<HTMLIFrameElement>()
const hostConflictListeners = new Set<(conflict: HostConflictNotice) => void>()

/**
 * Host-owned per-file serialized save chains + load-epoch-scoped mtime cache:
 * - `hostSaveChains` serializes concurrent/unmount writes per filePath so writes never interleave.
 * - `hostKnownMtimeByScope` chains mtime ONLY within the same `(boardInstanceId, fileLoadEpoch)` view
 *   so rapid edits + iframe unmount saves never self-409, while independent tabs or stale reloads
 *   retain their own baseline mtime and properly trigger 409 conflict checks.
 */
const MAX_SCOPED_MTIME_ENTRIES = 512
const hostKnownMtimeByScope = new Map<string, number>()
const hostSaveChains = new Map<string, Promise<any>>()

function getTargetOrigin(): string {
  try {
    if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
      return window.location.origin
    }
  } catch {}
  return '*'
}

function emitHostConflict(conflict: HostConflictNotice) {
  if (hostConflictListeners.size === 0) return
  hostConflictListeners.forEach((listener) => {
    try {
      listener(conflict)
    } catch {}
  })
}

function recordScopedMtime(scopeId: string | undefined | null, filePath: string, mtime?: number | null) {
  if (!scopeId || !filePath || typeof mtime !== 'number' || !Number.isFinite(mtime)) return
  const key = `${scopeId}::${filePath}`
  if (hostKnownMtimeByScope.has(key)) {
    hostKnownMtimeByScope.delete(key)
  } else if (hostKnownMtimeByScope.size >= MAX_SCOPED_MTIME_ENTRIES) {
    const oldest = hostKnownMtimeByScope.keys().next().value
    if (oldest !== undefined) hostKnownMtimeByScope.delete(oldest)
  }
  hostKnownMtimeByScope.set(key, mtime)
}

function waitHostSave(filePath: string): Promise<void> {
  if (!filePath) return Promise.resolve()
  const pending = hostSaveChains.get(filePath)
  return pending ? pending.then(() => {}, () => {}) : Promise.resolve()
}

function enqueueHostSave(
  filePath: string,
  content: Record<string, unknown>,
  fallbackMtime?: number | null,
  workspace?: string | null,
  scopeKey?: string | null,
): Promise<any> {
  const prev = hostSaveChains.get(filePath) || Promise.resolve()
  const next = prev.catch(() => {}).then(async () => {
    const scopedKey = scopeKey ? `${scopeKey}::${filePath}` : ''
    const known = scopedKey ? hostKnownMtimeByScope.get(scopedKey) : undefined
    const effectiveMtime = known !== undefined
      ? known
      : (typeof fallbackMtime === 'number' && Number.isFinite(fallbackMtime) ? fallbackMtime : undefined)
    const response = await fetch('/drawnix/api/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path: filePath,
        content,
        ...(workspace ? { workspace } : {}),
        ...(typeof effectiveMtime === 'number' ? { mtime: effectiveMtime } : {}),
      }),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      const err: any = new Error(data?.error || `HTTP ${response.status}`)
      err.status = response.status
      err.data = data
      if (response.status === 409) {
        emitHostConflict({
          filePath,
          content,
          workspace,
          scopeKey,
          message: err.message,
        })
      }
      throw err
    }
    if (typeof data?.mtime === 'number') {
      recordScopedMtime(scopeKey, filePath, data.mtime)
      if (typeof data?.path === 'string') {
        recordScopedMtime(scopeKey, data.path, data.mtime)
      }
    }
    return data
  })
  const cleanup = () => {
    if (hostSaveChains.get(filePath) === tracked) {
      hostSaveChains.delete(filePath)
    }
  }
  const tracked = next.then(cleanup, cleanup)
  hostSaveChains.set(filePath, tracked)
  return next
}

function broadcastThemeToAllWhiteboards(theme: 'dark' | 'light') {
  activeWhiteboardPanes.forEach((sync) => {
    try { sync(theme) } catch {}
  })
}

function notifyMountedIframesRefreshList() {
  const origin = getTargetOrigin()
  activeWhiteboardIframes.forEach((iframe) => {
    try {
      iframe.contentWindow?.postMessage({ type: 'DSH_REFRESH_WHITEBOARD_FILES' }, origin)
    } catch {}
  })
}

/**
 * Binds `@kewen/dsh-ui` `syncHostThemeToIframe` to a mounted whiteboard `<iframe>`
 * so host `--dsw-*`, `--dsh-corner-shape`, `data-hs-active`, `data-theme`, and
 * `body[data-ds-dark-theme]` sync live into the whiteboard iframe document.
 */
export function bindWhiteboardIframeTheme(iframe: HTMLIFrameElement): () => void {
  return syncHostThemeToIframe(iframe)
}

function getHostTheme(): 'dark' | 'light' {
  if (activeThemeSnapshotScheme === 'dark' || activeThemeSnapshotScheme === 'light') {
    return activeThemeSnapshotScheme
  }
  if (typeof document === 'undefined') return 'light'
  const doc = document.documentElement
  const body = document.body

  // 1. DSH 官方 ThemePresenter 规范探针（最高优先级）：
  // DSH 在深色模式下：body 具有 'data-ds-dark-theme'，且 doc.style.colorScheme 为 'dark'
  // DSH 在浅色模式下：body 会被彻底移除 'data-ds-dark-theme'，且 doc.style.colorScheme 为 'light'
  const colorScheme = doc?.style?.colorScheme
  if (colorScheme === 'dark') return 'dark'
  if (colorScheme === 'light') return 'light'

  const themeSource = doc?.getAttribute('data-ds-theme-source')
  if (themeSource === 'dark') return 'dark'
  if (themeSource === 'light') return 'light'

  if (body?.hasAttribute('data-ds-dark-theme')) return 'dark'

  // 2. 通用属性与 class 适配（兼容外部/独立模式）
  const docTheme = doc?.getAttribute('data-theme')
  const bodyTheme = body?.getAttribute('data-theme')
  if (docTheme === 'dark' || bodyTheme === 'dark' || doc?.getAttribute('data-color-mode') === 'dark') return 'dark'
  if (docTheme === 'light' || bodyTheme === 'light' || doc?.getAttribute('data-color-mode') === 'light') return 'light'

  if (doc?.classList?.contains('dark') || body?.classList?.contains('dark')) return 'dark'
  if (doc?.classList?.contains('light') || body?.classList?.contains('light')) return 'light'

  // 3. 在 DSH 宿主环境下，若已初始化渲染但 body 无 'data-ds-dark-theme'，确证为浅色模式
  if (body && (themeSource !== null || doc?.querySelector('meta[name="theme-color"]') || body.style.getPropertyValue('--dsw-content-font-size'))) {
    return 'light'
  }

  // 4. 仅在宿主完全未声明任何主题倾向时才兜底系统外观
  try {
    if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      return 'dark'
    }
  } catch {}
  return 'light'
}

interface SlotsApi {
  inject(key: string, callback: () => () => void): void
  register(
    entry: {
      name: string
      id?: string
      key?: string
      order?: number
      priority?: number
      label?: string
      locale?: string
      inject?: (...args: any[]) => Record<string, unknown>
    },
    component: unknown,
  ): () => void
}

interface SidebarRightTabsApi {
  register(typeDef: {
    id: string
    kind: string
    multiple?: boolean
    priority?: string
    keepMounted?: boolean
    patterns?: string[]
    canOpen?: (address: string) => boolean
    title: (address?: string) => string
    guide?: Array<{
      id: string
      commandId?: string
      order?: number
      title: () => string
      description: () => string
      icon: unknown
    }>
  }): () => void
}

interface SidebarRightApi {
  openTab(kind: string, options?: { params?: Record<string, unknown>; paneId?: string }): void
  openResource(address: string, options?: { params?: Record<string, unknown>; kind?: string }): void
  openResourceIn?: (sessionId: string, address: string, options?: { params?: Record<string, unknown>; kind?: string }) => void
  registerCloseHandler?: (kind: string, handler: (sessionId: string, tab: any) => void) => () => void
  close?: (tabId: string) => void
  screen?: () => any
  mounted?: { getSnapshot?: () => string | undefined }
  openTabs?: { getSnapshot?: () => any[] }
}

function resolveSessionWorkspace(sessionId?: string): string | undefined {
  if (!sessionId || !activeSessionsService) return undefined
  try {
    const snap = typeof activeSessionsService.list?.getSnapshot === 'function'
      ? activeSessionsService.list.getSnapshot()
      : null
    const entry = snap?.byId?.[sessionId]
    const cwd = entry?.cwd || entry?.header?.cwd
    return typeof cwd === 'string' && cwd ? cwd : undefined
  } catch {
    return undefined
  }
}

/** Parses DSH resource addresses like dsh-resource://file/session/<id>/<path> or dsh-resource://file/absolute/<path> */
export function parseFileAddress(address?: string): { sessionId?: string; path?: string } | undefined {
  if (!address || typeof address !== 'string') return undefined
  if (!address.startsWith('dsh-resource://file/')) {
    if (address.toLowerCase().includes('.drawnix')) {
      // Short-circuit POSIX, UNC, and Windows drive-letter paths BEFORE new URL(),
      // because WHATWG URL treats "C:\..." as scheme "c:" and strips the drive letter!
      if (address.startsWith('/') || /^[A-Za-z]:[\\/]/.test(address) || address.startsWith('\\\\')) {
        return { path: address }
      }
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(address)) {
        try {
          const u = new URL(address)
          let p = decodeURIComponent(u.pathname)
          if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1)
          return { path: p }
        } catch {}
      }
      return { path: address }
    }
    return undefined
  }
  try {
    const end = address.search(/[?#]/)
    const raw = address.slice(20, end === -1 ? undefined : end)
    const [scope, ...rest] = raw.split('/')
    if (scope === 'session') {
      const [sessionId, ...segments] = rest
      if (!sessionId || segments.length === 0) return undefined
      return {
        sessionId: decodeURIComponent(sessionId),
        path: segments.map(decodeURIComponent).join('/'),
      }
    }
    if (scope === 'absolute') {
      const unc = rest[0] === '' && rest.length > 1
      const segments = (unc ? rest.slice(1) : rest).map(decodeURIComponent)
      if (segments.length === 0 || segments[0] === '') return undefined
      if (unc) return { path: `//${segments.join('/')}` }
      const isDrive = /^[A-Za-z]:$/.test(segments[0])
      return { path: isDrive ? segments.join('/') : `/${segments.join('/')}` }
    }
    return { path: rest.map(decodeURIComponent).join('/') }
  } catch {}
  return undefined
}

/** Guide artwork icon displayed in the right sidebar new tab launcher */
export function GuideArtworkWhiteboard({ size = 36, className }: { size?: number; className?: string }) {
  const brandStroke = 'var(--dsw-alias-state-business-primary)'
  return createElement(
    'svg',
    {
      width: size,
      height: size,
      className,
      viewBox: '0 0 36 36',
      fill: 'none',
      xmlns: 'http://www.w3.org/2000/svg',
      'aria-hidden': 'true',
    },
    createElement('rect', {
      x: 5,
      y: 7,
      width: 26,
      height: 20,
      rx: 4,
      stroke: brandStroke,
      strokeWidth: 2,
    }),
    createElement('path', {
      d: 'M10 21L15 15L20 19L26 13',
      stroke: brandStroke,
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
    createElement('circle', {
      cx: 12,
      cy: 12,
      r: 1.5,
      fill: brandStroke,
    }),
    createElement('path', {
      d: 'M13 27V30M23 27V30',
      stroke: brandStroke,
      strokeWidth: 2,
      strokeLinecap: 'round',
    }),
  )
}

/** Converts an absolute or workspace path to a DSH-compliant resource URI */
export function toDshResourceAddress(filePath: string): string {
  if (!filePath || typeof filePath !== 'string') return ''
  if (filePath.startsWith('dsh-resource://')) return filePath
  const normalized = filePath.replace(/\\/g, '/')
  const unc = normalized.startsWith('//')
  const absolute = normalized.replace(/^\/+/, '')
  const encoded = absolute.split('/').map(segment => encodeURIComponent(segment).replace(/%3A/gi, ':')).join('/')
  return `dsh-resource://file/absolute/${unc ? '/' : ''}${encoded}`
}

function isBlankConversationView(): boolean {
  try {
    return typeof document !== 'undefined' && document.querySelector('[data-slot="main"] [data-phase="hero"]') !== null
  } catch {
    return false
  }
}

/**
 * DSH 在“新会话”时会复用已存在的空白会话（ui-workspace `createInWorkspace`）。
 * 如果这个空白会话曾经打开并全屏过一个白板 Tab，`dsh.sidebar-right` 会把整块
 * 全屏白板从 localStorage 恢复出来，于是用户一新建会话就看到一个全屏白板。
 */
function closeStaleWhiteboardOnNewSession(
  sidebarRight: SidebarRightApi | undefined,
  prevMounted: string | undefined,
  wasBlankBefore: boolean,
): () => void {
  if (!sidebarRight) return () => {}

  let cancelled = false
  let timerId: ReturnType<typeof setTimeout> | null = null

  const cancel = () => {
    cancelled = true
    if (timerId !== null) {
      clearTimeout(timerId)
      timerId = null
    }
  }

  const attempt = (remaining: number) => {
    timerId = null
    if (cancelled || remaining <= 0) return
    try {
      const mounted = typeof sidebarRight.mounted?.getSnapshot === 'function'
        ? sidebarRight.mounted.getSnapshot()
        : undefined
      const switchedOrAlreadyBlank = wasBlankBefore || !prevMounted || mounted !== prevMounted
      if (mounted && switchedOrAlreadyBlank && isBlankConversationView()) {
        const tabs = typeof sidebarRight.openTabs?.getSnapshot === 'function'
          ? sidebarRight.openTabs.getSnapshot()
          : []
        const stale = (tabs || []).filter(
          (tab: any) => tab && tab.sessionId === mounted && tab.kind === DRAWNIX_KIND,
        )
        if (stale.length === 0) {
          return
        }
        let allClosed = true
        for (const tab of stale) {
          try {
            if (typeof sidebarRight.close === 'function') {
              sidebarRight.close(tab.tabId)
            }
          } catch {
            allClosed = false
          }
        }
        if (allClosed) {
          return
        }
      }
    } catch {}
    if (!cancelled) {
      timerId = setTimeout(() => attempt(remaining - 1), 80)
    }
  }

  timerId = setTimeout(() => attempt(12), 0)
  return cancel
}

interface TabPathEntry {
  path: string | null
  navRevision: number
}

const tabPathListeners = new Map<string, Set<() => void>>()
const tabPathMap = new Map<string, TabPathEntry>()

function notifyTabListeners(tabId: string) {
  const listeners = tabPathListeners.get(tabId)
  if (listeners) {
    listeners.forEach((fn) => {
      try { fn() } catch {}
    })
  }
}

function setTabActivePath(tabId: string, path: string | null, navRevision = 0) {
  if (!tabId) return
  const prev = tabPathMap.get(tabId)
  if (prev && prev.path === path && prev.navRevision === navRevision) return
  tabPathMap.set(tabId, { path, navRevision })
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`dsh_drawnix_tab_${tabId}`, path || '')
      localStorage.setItem(`dsh_drawnix_tab_rev_${tabId}`, String(navRevision))
    }
  } catch {}
  notifyTabListeners(tabId)
}

function clearTabActivePath(tabId: string) {
  if (!tabId) return
  tabPathMap.delete(tabId)
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(`dsh_drawnix_tab_${tabId}`)
      localStorage.removeItem(`dsh_drawnix_tab_rev_${tabId}`)
    }
  } catch {}
  notifyTabListeners(tabId)
}

function resolveEffectiveTabTarget(tabInfo: any): {
  tabId: string | undefined
  navRevision: number
  targetPath: string | null
  workspace: string | undefined
  navPath: string | null
  navWorkspace: string | undefined
  hasExplicitEmptyOverride: boolean
} {
  const tabId = tabInfo?.tab?.id as string | undefined
  const navRevision = typeof tabInfo?.tab?.navigation?.revision === 'number'
    ? tabInfo.tab.navigation.revision
    : 0
  const activeAddress = tabInfo?.tab?.navigation?.address || tabInfo?.tab?.contentId || ''
  const parsedFile = parseFileAddress(activeAddress)
  const navPath = (tabInfo?.tab?.navigation?.params?.path as string | undefined) || parsedFile?.path || null
  const navWorkspace = (tabInfo?.tab?.navigation?.params?.workspace as string | undefined)
    || resolveSessionWorkspace(parsedFile?.sessionId)

  if (tabId) {
    let entry = tabPathMap.get(tabId)
    if (!entry && typeof window !== 'undefined') {
      try {
        const storedPath = localStorage.getItem(`dsh_drawnix_tab_${tabId}`)
        const storedRevRaw = localStorage.getItem(`dsh_drawnix_tab_rev_${tabId}`)
        if (storedRevRaw !== null && Number(storedRevRaw) === navRevision && storedPath !== null) {
          entry = { path: storedPath || null, navRevision }
          tabPathMap.set(tabId, entry)
        } else if (!navPath && storedPath) {
          entry = { path: storedPath, navRevision }
          tabPathMap.set(tabId, entry)
        }
      } catch {}
    }

    if (entry && entry.navRevision === navRevision) {
      return {
        tabId,
        navRevision,
        targetPath: entry.path,
        workspace: entry.path && entry.path === navPath ? navWorkspace : undefined,
        navPath,
        navWorkspace,
        hasExplicitEmptyOverride: entry.path === null,
      }
    }
  }

  if (navPath) {
    return {
      tabId,
      navRevision,
      targetPath: navPath,
      workspace: navWorkspace,
      navPath,
      navWorkspace,
      hasExplicitEmptyOverride: false,
    }
  }

  let standaloneFallback: string | null = null
  if (!tabId && typeof window !== 'undefined') {
    try {
      standaloneFallback = localStorage.getItem('dsh_drawnix_active_file')
    } catch {}
  }
  return {
    tabId,
    navRevision,
    targetPath: standaloneFallback,
    workspace: undefined,
    navPath,
    navWorkspace,
    hasExplicitEmptyOverride: false,
  }
}

function WhiteboardMiniIcon({ size = 14 }: { size?: number }) {
  return createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
    },
    createElement('rect', {
      x: 2,
      y: 2,
      width: 12,
      height: 10,
      rx: 1.5,
      stroke: 'currentColor',
      strokeWidth: 1.3,
    }),
    createElement('path', {
      d: 'M5 9L7 7L10 10L12 8',
      stroke: 'currentColor',
      strokeWidth: 1.3,
      strokeLinecap: 'round',
    }),
  )
}

/** Tab Title chip displayed on the tab bar */
export function DrawnixTitle(props: { useTabInfo?: () => any }) {
  let tabInfo: any = null
  try {
    if (typeof props?.useTabInfo === 'function') {
      tabInfo = props.useTabInfo()
    }
  } catch {}

  const { tabId, targetPath, hasExplicitEmptyOverride } = resolveEffectiveTabTarget(tabInfo)
  const [, setTick] = useState(0)

  useEffect(() => {
    if (!tabId) return
    const onUpdate = () => setTick(t => t + 1)
    let set = tabPathListeners.get(tabId)
    if (!set) {
      set = new Set()
      tabPathListeners.set(tabId, set)
    }
    set.add(onUpdate)
    return () => {
      set?.delete(onUpdate)
      if (set?.size === 0) tabPathListeners.delete(tabId)
    }
  }, [tabId])

  let label: string | null = null
  if (targetPath) {
    label = targetPath.replace(/\\/g, '/').split('/').pop()?.replace(/\.drawnix(\.json)?$/i, '') || null
  } else if (hasExplicitEmptyOverride) {
    label = '白板'
  }
  if (!label) {
    label = tabInfo?.tab?.title || '白板'
  }

  return createElement(
    'span',
    {
      className: 'dsh-wb-tab-title',
      title: targetPath || label || 'DSH 白板',
    },
    createElement(WhiteboardMiniIcon, { size: 14 }),
    createElement('span', { className: 'dsh-wb-tab-title-text' }, label),
  )
}

interface WhiteboardFileEntry {
  name: string
  path: string
}

/** Outer whiteboard file picker popover built on `@kewen/dsh-ui` `MenuSurface` */
export function WhiteboardFilePicker({
  activePath,
  workspace,
  onSelect,
  onClose,
}: {
  activePath?: string | null
  workspace?: string
  onSelect: (path: string) => void
  onClose: () => void
}) {
  const [files, setFiles] = useState<WhiteboardFileEntry[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    const qs = workspace ? `?workspace=${encodeURIComponent(workspace)}` : ''
    fetch(`/drawnix/api/files${qs}`)
      .then(res => res.json())
      .then((data) => {
        if (cancelled) return
        const list = Array.isArray(data?.files) ? data.files : []
        setFiles(list.filter((f: any) => f && typeof f.path === 'string'))
        setLoading(false)
      })
      .catch(() => {
        if (!cancelled) {
          setFiles([])
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [workspace])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Element | null
      if (target?.closest?.('.dsh-wb-doc-actions')) return
      onClose()
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [onClose])

  return createElement(
    MenuSurface,
    {
      compact: true,
      origin: 'top right',
      className: 'dsh-wb-picker-popover',
      role: 'menu',
      'aria-label': '切换工作区画板',
    },
    loading
      ? createElement(LoadingState, { title: '加载白板列表…' })
      : files.length === 0
        ? createElement(EmptyState, {
            icon: createElement(FolderIcon, null),
            title: '暂无白板文件',
            description: '可在白板内新建画板',
          })
        : createElement(
            'div',
            { className: 'dsh-wb-picker-list' },
            files.map((file) => {
              const isCurrent = Boolean(activePath && file.path === activePath)
              return createElement(
                'button',
                {
                  key: file.path,
                  type: 'button',
                  role: 'menuitem',
                  'aria-current': isCurrent ? 'true' : undefined,
                  className: 'hs-msurf-item dsh-wb-picker-item',
                  title: file.path,
                  onClick: () => {
                    onSelect(file.path)
                    onClose()
                  },
                },
                createElement(FolderIcon, null),
                createElement('span', { className: 'dsh-wb-picker-name' }, file.name || file.path),
                isCurrent
                  ? createElement('span', { className: 'dsh-wb-picker-check' }, createElement(CheckIcon, null))
                  : null,
              )
            }),
          ),
  )
}

/** Whiteboard Body Pane hosting Drawnix */
export function DrawnixPane(props: { useTabInfo?: () => any }) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [conflict, setConflict] = useState<HostConflictNotice | null>(null)
  const [resolvingConflict, setResolvingConflict] = useState(false)
  const [toast, setToast] = useState<ToastData | null>(null)
  const lastDispatchedKeyRef = useRef<string | null>(null)
  const [currentTheme, setCurrentTheme] = useState<'dark' | 'light'>(() => getHostTheme())
  const currentThemeRef = useRef(currentTheme)
  currentThemeRef.current = currentTheme

  const pushToast = (message: string, tone: ToastData['tone'] = 'default') => {
    toastSeq += 1
    setToast({ id: toastSeq, message, tone })
  }

  let tabInfo: any = null
  try {
    if (typeof props?.useTabInfo === 'function') {
      tabInfo = props.useTabInfo()
    }
  } catch {}

  const { tabId, navRevision, targetPath, workspace, navPath, navWorkspace } = resolveEffectiveTabTarget(tabInfo)
  const navRevisionRef = useRef(navRevision)
  navRevisionRef.current = navRevision
  const navPathRef = useRef(navPath)
  navPathRef.current = navPath
  const navWorkspaceRef = useRef(navWorkspace)
  navWorkspaceRef.current = navWorkspace
  const prevNavRevisionRef = useRef(navRevision)
  const targetSpecRef = useRef<{ path: string; workspace?: string; reload?: boolean; fromCache?: boolean } | null>(
    targetPath ? { path: targetPath, workspace, fromCache: !navPath } : null,
  )
  targetSpecRef.current = targetPath ? { path: targetPath, workspace, fromCache: !navPath } : null

  const [iframeBaseSrc] = useState(() => {
    const initTheme = getHostTheme()
    return `/drawnix/index.html?theme=${initTheme}${tabId ? `&tabId=${encodeURIComponent(tabId)}` : ''}`
  })
  const iframeSrc = reloadNonce > 0 ? `${iframeBaseSrc}&retry=${reloadNonce}` : iframeBaseSrc
  const iframeReadyRef = useRef(false)
  const pendingSpecRef = useRef<{ path: string; workspace?: string; reload?: boolean; fromCache?: boolean } | null>(null)
  const dispatchSeqRef = useRef(0)

  const syncThemeToIframe = (forcedTheme?: 'dark' | 'light') => {
    try {
      const theme = forcedTheme || (activeThemeSnapshotScheme || getHostTheme())
      if (currentThemeRef.current !== theme) {
        setCurrentTheme(theme)
      }
      const iframe = iframeRef.current
      if (iframe) {
        if (iframe.contentDocument?.documentElement) {
          iframe.contentDocument.documentElement.setAttribute('data-theme', theme)
          iframe.contentDocument.documentElement.style.colorScheme = theme
        }
        iframe.contentWindow?.postMessage({ type: 'DSH_THEME_CHANGE', theme }, getTargetOrigin())
      }
    } catch {}
  }

  const dispatchFileToIframe = (path: string, ws?: string, reload = false, fromCache = false) => {
    const seq = ++dispatchSeqRef.current
    pendingSpecRef.current = { path, workspace: ws, reload, fromCache }
    try {
      const iframe = iframeRef.current
      if (iframe && iframe.contentWindow && iframeReadyRef.current) {
        const msg = {
          type: 'DSH_OPEN_WHITEBOARD_FILE',
          path,
          ...(ws ? { workspace: ws } : {}),
          force: true,
          reload,
          fromCache,
          seq,
        }
        iframe.contentWindow.postMessage(msg, getTargetOrigin())
        pendingSpecRef.current = null
      }
    } catch {}
  }

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const isFromMyIframe = event.source === iframeRef.current?.contentWindow
      if (!isFromMyIframe) return

      if (event.data && event.data.type === 'DSH_WHITEBOARD_READY') {
        iframeReadyRef.current = true
        setLoaded(true)
        setLoadError(false)
        const pending = pendingSpecRef.current || targetSpecRef.current
        if (pending && pending.path) {
          pendingSpecRef.current = null
          dispatchFileToIframe(pending.path, pending.workspace, Boolean(pending.reload), Boolean(pending.fromCache))
        }
      } else if (event.data && event.data.type === 'DSH_WHITEBOARD_ACTIVE_FILE_CHANGED') {
        const nextPath = typeof event.data.path === 'string' && event.data.path ? event.data.path : null
        const nextWs = nextPath && nextPath === navPathRef.current ? navWorkspaceRef.current : undefined
        targetSpecRef.current = nextPath ? { path: nextPath, workspace: nextWs, fromCache: false } : null
        if (tabId) {
          lastDispatchedKeyRef.current = nextPath ? `${nextPath}::${nextWs || ''}::${navRevisionRef.current}` : null
          setTabActivePath(tabId, nextPath, navRevisionRef.current)
        }
      } else if (event.data && event.data.type === 'DSH_WHITEBOARD_THEME_CHANGED' && event.data.theme) {
        const newTheme = event.data.theme
        if ((newTheme === 'dark' || newTheme === 'light') && currentThemeRef.current !== newTheme) {
          setCurrentTheme(newTheme)
        }
      } else if (event.data && event.data.type === 'DSH_WHITEBOARD_SAVE_CONFLICT' && event.data.path) {
        setConflict({
          filePath: String(event.data.path),
          content: (event.data.content && typeof event.data.content === 'object') ? event.data.content : { children: [] },
          workspace: typeof event.data.workspace === 'string' ? event.data.workspace : workspace,
          scopeKey: typeof event.data.scopeKey === 'string' ? event.data.scopeKey : null,
          message: typeof event.data.message === 'string' ? event.data.message : '文件已在外部发生变更',
        })
      } else if (event.data && event.data.type === 'DSH_WHITEBOARD_NOTICE' && event.data.message) {
        const tone = event.data.tone === 'ok' || event.data.tone === 'warn' || event.data.tone === 'error'
          ? event.data.tone
          : 'default'
        pushToast(String(event.data.message), tone)
      }
    }
    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [tabId, workspace])

  // Subscribe to host save 409 conflicts matching this pane's active document
  useEffect(() => {
    const onConflict = (notice: HostConflictNotice) => {
      const currentTarget = targetSpecRef.current?.path
      if (!currentTarget || currentTarget === notice.filePath) {
        setConflict(notice)
      }
    }
    hostConflictListeners.add(onConflict)
    return () => {
      hostConflictListeners.delete(onConflict)
    }
  }, [])

  // Wire `@kewen/dsh-ui` `syncHostThemeToIframe` on every mounted whiteboard `<iframe>`
  // AND flush pending debounced save on unmount via host serialized save queue.
  useLayoutEffect(() => {
    const iframe = iframeRef.current
    const disposeHostBridge = iframe ? bindWhiteboardIframeTheme(iframe) : () => {}
    if (iframe) {
      activeWhiteboardIframes.add(iframe)
    }
    return () => {
      disposeHostBridge()
      if (iframe) {
        activeWhiteboardIframes.delete(iframe)
      }
      try {
        const take = (iframe?.contentWindow as any)?.__dshTakePendingSave
        const pending = typeof take === 'function' ? take() : null
        if (pending && pending.path && pending.content) {
          enqueueHostSave(
            pending.path,
            pending.content,
            pending.mtime,
            pending.workspace,
            pending.scopeKey,
          ).catch((e) => {
            console.warn('[dsh-drawnix] 卸载前保存失败:', e?.message || e)
          })
        }
      } catch {}
    }
  }, [reloadNonce])

  useEffect(() => {
    const navRevChanged = prevNavRevisionRef.current !== navRevision
    prevNavRevisionRef.current = navRevision
    if (!targetPath) return
    if (tabId) setTabActivePath(tabId, targetPath, navRevision)
    const dispatchKey = `${targetPath}::${workspace || ''}::${navRevision}`
    if (lastDispatchedKeyRef.current === dispatchKey) return

    lastDispatchedKeyRef.current = dispatchKey
    dispatchFileToIframe(targetPath, workspace, navRevChanged, !navPath)
  }, [targetPath, workspace, tabId, navRevision, navPath])

  useEffect(() => {
    const syncThisPane = (forcedTheme?: 'dark' | 'light') => {
      syncThemeToIframe(forcedTheme)
    }
    activeWhiteboardPanes.add(syncThisPane)

    let lastKnownHostTheme = getHostTheme()
    let observer: MutationObserver | null = null
    try {
      observer = new MutationObserver(() => {
        const cur = getHostTheme()
        if (cur !== lastKnownHostTheme) {
          lastKnownHostTheme = cur
          syncThemeToIframe(cur)
        }
      })
      if (typeof document !== 'undefined') {
        if (document.documentElement) {
          observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['data-theme', 'class', 'data-color-mode', 'data-ds-theme-source', 'style'],
          })
        }
        if (document.body) {
          observer.observe(document.body, {
            attributes: true,
            attributeFilter: ['data-theme', 'class', 'data-ds-dark-theme', 'data-color-mode', 'style'],
          })
        }
      }
    } catch {}

    let mql: MediaQueryList | null = null
    const handleMql = () => {
      const cur = getHostTheme()
      if (cur !== lastKnownHostTheme) {
        lastKnownHostTheme = cur
        syncThemeToIframe(cur)
      }
    }
    try {
      if (typeof window !== 'undefined' && window.matchMedia) {
        mql = window.matchMedia('(prefers-color-scheme: dark)')
        mql.addEventListener ? mql.addEventListener('change', handleMql) : mql.addListener(handleMql)
      }
    } catch {}

    return () => {
      activeWhiteboardPanes.delete(syncThisPane)
      observer?.disconnect()
      if (mql) {
        mql.removeEventListener ? mql.removeEventListener('change', handleMql) : mql.removeListener(handleMql)
      }
    }
  }, [])

  const handleReloadLatestFromDisk = () => {
    if (!conflict) return
    const { filePath, workspace: ws } = conflict
    setConflict(null)
    dispatchFileToIframe(filePath, ws || undefined, true)
    pushToast('已重新加载磁盘最新画板', 'ok')
  }

  const handleForceOverwrite = async () => {
    if (!conflict || resolvingConflict) return
    setResolvingConflict(true)
    try {
      const response = await fetch('/drawnix/api/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          path: conflict.filePath,
          content: conflict.content,
          ...(conflict.workspace ? { workspace: conflict.workspace } : {}),
        }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(data?.error || `HTTP ${response.status}`)
      }
      if (typeof data?.mtime === 'number') {
        recordScopedMtime(conflict.scopeKey, conflict.filePath, data.mtime)
      }
      setConflict(null)
      notifyMountedIframesRefreshList()
      dispatchFileToIframe(conflict.filePath, conflict.workspace || undefined, true)
      pushToast('已覆盖保存当前画板修改', 'ok')
    } catch (err: any) {
      pushToast(`覆盖保存失败：${err?.message || '未知错误'}`, 'error')
    } finally {
      setResolvingConflict(false)
    }
  }

  const handleRetryIframeLoad = () => {
    setLoadError(false)
    setLoaded(false)
    setReloadNonce(n => n + 1)
  }

  return createElement(
    'div',
    { className: 'dsh-wb-pane' },
    !loaded && !loadError
      ? createElement(
          'div',
          { className: 'dsh-wb-overlay dsh-wb-overlay--loading' },
          createElement(LoadingState, { title: '正在加载白板画布…' }),
        )
      : null,
    loadError
      ? createElement(
          'div',
          { className: 'dsh-wb-overlay' },
          createElement(EmptyState, {
            icon: createElement(WhiteboardPanelIcon, { size: 24 }),
            title: '白板画布未能加载',
            description: '请检查本地白板服务状态后重新加载。',
            action: createElement(
              Button,
              { variant: 'outline', size: 'sm', onClick: handleRetryIframeLoad },
              '重新加载',
            ),
          }),
        )
      : null,
    createElement('iframe', {
      key: `${tabId || 'whiteboard-pane'}:${reloadNonce}`,
      ref: (el: HTMLIFrameElement | null): void => {
        if (iframeRef.current !== el) {
          iframeReadyRef.current = false
          iframeRef.current = el
        }
      },
      src: iframeSrc,
      // @ts-ignore
      allowtransparency: 'true',
      onLoad: () => {
        setLoaded(true)
        setLoadError(false)
      },
      onError: () => {
        setLoadError(true)
      },
      className: 'dsh-wb-iframe',
      title: 'Drawnix Whiteboard',
    }),
    createElement(
      Modal,
      {
        open: Boolean(conflict),
        onClose: () => {
          if (!resolvingConflict) setConflict(null)
        },
        title: '检测到画板文件并发冲突',
        description: conflict?.message || '该画板文件已在外部被修改，请选择保留版本：',
        auxiliaryAction: createElement(
          Button,
          {
            variant: 'ghost',
            size: 'sm',
            disabled: resolvingConflict,
            onClick: () => setConflict(null),
          },
          '暂不处理',
        ),
        cancelLabel: '加载磁盘最新版',
        onCancel: handleReloadLatestFromDisk,
        confirmLabel: '覆盖保存当前修改',
        onConfirm: handleForceOverwrite,
        confirmLoading: resolvingConflict,
      },
      conflict
        ? createElement('div', { className: 'dsh-wb-conflict-meta' }, conflict.filePath)
        : null,
    ),
    createElement(Toast, {
      toast,
      onDone: () => setToast(null),
    }),
  )
}

/** 主区全局面板：与「扩展」「定时任务」同级，不依附任何会话 */
export function WhiteboardPanel() {
  return createElement(DrawnixPane, { useTabInfo: usePanelTabInfo })
}

/** 官方侧栏面板列表里的白板图标 */
export function WhiteboardPanelIcon({ size = 18 }: { size?: number }) {
  return createElement(
    'svg',
    { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    createElement('rect', { x: 2, y: 2, width: 12, height: 10, rx: 1.5, stroke: 'currentColor', strokeWidth: 1.2 }),
    createElement('path', { d: 'M5 9L7 7L10 10L12 8', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
  )
}

/** 挂载在普通文件文档查看器操作栏的“在白板中编辑”按钮与快速文件切换浮层 */
export function OpenInDrawnixAction({ absolutePath, ctx }: { absolutePath?: string; ctx?: any }) {
  const [pickerOpen, setPickerOpen] = useState(false)

  if (!absolutePath || typeof absolutePath !== 'string') return null
  const lower = absolutePath.toLowerCase()
  if (!lower.endsWith('.drawnix') && !lower.endsWith('.drawnix.json')) return null

  const openPathInDrawnix = (filePath: string) => {
    try {
      const sidebarRight = ctx?.get ? ctx.get('sidebarRight') : ctx?.sidebarRight
      if (sidebarRight && typeof sidebarRight.openResource === 'function') {
        sidebarRight.openResource(toDshResourceAddress(filePath))
      } else if (sidebarRight && typeof sidebarRight.openTab === 'function') {
        sidebarRight.openTab(DRAWNIX_KIND, { params: { path: filePath } })
      }
    } catch (e) {
      console.warn('[dsh-drawnix] failed to open in drawnix tab', e)
    }
  }

  return createElement(
    'span',
    { className: 'dsh-wb-doc-actions' },
    createElement(
      Button,
      {
        variant: 'toolbar',
        size: 'sm',
        icon: createElement(WhiteboardMiniIcon, { size: 13 }),
        tip: '在 Drawnix 白板中图形化编辑',
        title: '在 Drawnix 白板中图形化编辑',
        onClick: () => openPathInDrawnix(absolutePath),
      },
      '在白板中编辑',
    ),
    createElement(
      Button,
      {
        variant: 'ghost',
        size: 'sm',
        tip: '切换打开其它白板文件',
        title: '切换打开其它白板文件',
        'aria-label': '切换打开其它白板文件',
        'aria-expanded': pickerOpen,
        onClick: () => setPickerOpen(open => !open),
      },
      createElement(ChevronDownIcon, null),
    ),
    pickerOpen
      ? createElement(WhiteboardFilePicker, {
          activePath: absolutePath,
          onSelect: (nextPath) => openPathInDrawnix(nextPath),
          onClose: () => setPickerOpen(false),
        })
      : null,
  )
}

// 顶层只声明核心必需的 slots，避免可选服务（如精简/移动端环境缺少 uiWorkspace 或 theme）
// 导致整个插件 Fiber 永久处于 PENDING；其余服务通过子作用域 ctx.inject 按需接入。
export const inject = ['slots']

export function apply(ctx: any): void {
  try {
    ctx.effect(() => {
      const disposeShared = mountDshUiStyles()
      const disposePlugin = injectPluginStyles(DRAWNIX_ID, whiteboardClientCss)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        disposePlugin()
        disposeShared()
      }
    }, 'ui-sidebar-drawnix: dsh-ui styles')

    if (typeof window !== 'undefined') {
      ;(window as any).__dshWhiteboardHostSave = enqueueHostSave
      ;(window as any).__dshWhiteboardWaitSave = waitHostSave
      ctx.effect(() => () => {
        if ((window as any).__dshWhiteboardHostSave === enqueueHostSave) {
          delete (window as any).__dshWhiteboardHostSave
        }
        if ((window as any).__dshWhiteboardWaitSave === waitHostSave) {
          delete (window as any).__dshWhiteboardWaitSave
        }
      }, 'ui-sidebar-drawnix: host save queue bridge')
    }

    // 1. 可选绑定 sessions 服务：用于解析 dsh-resource://file/session/<id>/<relPath> 的工作区根目录
    ctx.inject(['sessions'], (sessScope: any) => {
      sessScope.effect(() => {
        activeSessionsService = sessScope.get ? sessScope.get('sessions') : sessScope.sessions
        return () => {
          activeSessionsService = null
        }
      }, 'ui-sidebar-drawnix: sessions resolver')
    })

    // 2. 可选绑定 uiWorkspace + sidebarRight：修复“新建会话复用空白会话时恢复残留全屏白板 Tab”
    ctx.inject(['uiWorkspace', 'sidebarRight'], (wsScope: any) => {
      wsScope.effect(() => {
        const uiWorkspace = wsScope.get ? wsScope.get('uiWorkspace') : wsScope.uiWorkspace
        const sidebarRight = (wsScope.get ? wsScope.get('sidebarRight') : wsScope.sidebarRight) as SidebarRightApi | undefined
        if (!uiWorkspace || !sidebarRight) return () => {}
        const proto = Object.getPrototypeOf(uiWorkspace)
        const originalStartSession = proto?.startSession
        if (typeof originalStartSession !== 'function') return () => {}

        let cancelActiveCheck: (() => void) | null = null
        const patchedStartSession = function (this: any, ...args: any[]) {
          if (cancelActiveCheck) {
            cancelActiveCheck()
            cancelActiveCheck = null
          }
          const prevMounted = typeof sidebarRight.mounted?.getSnapshot === 'function'
            ? sidebarRight.mounted.getSnapshot()
            : undefined
          const wasBlankBefore = isBlankConversationView()
          const result = originalStartSession.apply(this, args)
          cancelActiveCheck = closeStaleWhiteboardOnNewSession(sidebarRight, prevMounted, wasBlankBefore)
          return result
        }
        try {
          proto.startSession = patchedStartSession
        } catch {
          return () => {}
        }
        return () => {
          if (cancelActiveCheck) {
            cancelActiveCheck()
            cancelActiveCheck = null
          }
          if (proto.startSession === patchedStartSession) {
            proto.startSession = originalStartSession
          }
        }
      }, 'ui-sidebar-drawnix: drop stale fullscreen whiteboard tab on new session')
    })

    // 3. 可选监听 DSH 官方主题服务变更广播（0ms 极速响应）
    ctx.inject(['theme'], (themeScope: any) => {
      themeScope.effect(() => {
        const themeService = themeScope.get ? themeScope.get('theme') : (themeScope.theme || null)
        try {
          const snapshot = typeof themeService?.getTheme === 'function' ? themeService.getTheme() : null
          const scheme = snapshot?.active?.colorScheme || (snapshot?.preference === 'dark' ? 'dark' : (snapshot?.preference === 'light' ? 'light' : null))
          if (scheme === 'dark' || scheme === 'light') {
            activeThemeSnapshotScheme = scheme
            broadcastThemeToAllWhiteboards(scheme)
          }
        } catch {}

        const off = typeof themeScope.on === 'function'
          ? themeScope.on('theme/change', (snapshot: any) => {
            const scheme = snapshot?.active?.colorScheme || (snapshot?.preference === 'dark' ? 'dark' : (snapshot?.preference === 'light' ? 'light' : null))
            if (scheme === 'dark' || scheme === 'light') {
              activeThemeSnapshotScheme = scheme
              broadcastThemeToAllWhiteboards(scheme)
            }
          })
          : null

        return () => {
          if (typeof off === 'function') off()
        }
      }, 'ui-sidebar-drawnix: theme listener')
    })

    // 4. 注册右侧栏 Tab 类型定义
    ctx.inject(['sidebarRightTabs'], (tabsScope: any) => {
      const tabs = (tabsScope.get ? tabsScope.get('sidebarRightTabs') : tabsScope.sidebarRightTabs) as SidebarRightTabsApi | undefined
      if (!tabs) return
      tabsScope.effect(() => tabs.register({
        id: DRAWNIX_ID,
        kind: DRAWNIX_KIND,
        multiple: true,
        priority: 'extension',
        keepMounted: false,
        patterns: ['*.drawnix', '*.drawnix.json'],
        canOpen: (address: string) => {
          if (!address || typeof address !== 'string') return false
          const clean = address.split(/[?#]/)[0].toLowerCase()
          return clean.endsWith('.drawnix') || clean.endsWith('.drawnix.json')
        },
        title: (address?: string) => {
          if (address) {
            const parsed = parseFileAddress(address)
            if (parsed?.path) {
              const name = parsed.path.replace(/\\/g, '/').split('/').pop()?.replace(/\.drawnix(\.json)?$/i, '')
              if (name) return name
            }
          }
          return '白板'
        },
        guide: [{
          id: 'drawnix',
          commandId: 'drawnix.open',
          order: 40,
          title: () => '白板',
          description: () => 'Drawnix 架构图与思维导图白板',
          icon: GuideArtworkWhiteboard,
        }],
      }), 'ui-sidebar-drawnix: type registration')
    })

    // 5. 注册 UI 插槽（主区全局面板 + 右侧栏 Tab 正文与标题）
    const slots = (ctx.get ? ctx.get('slots') : ctx.slots) as SlotsApi | undefined
    if (slots) {
      slots.inject('sidebar.right.pane.tab', () => {
        const d1 = slots.register({ name: 'sidebar.right.pane.tab', key: DRAWNIX_ID }, DrawnixPane)
        const d2 = slots.register({ name: 'sidebar.right.pane.tab', key: DRAWNIX_KIND }, DrawnixPane)
        const d3 = slots.register({ name: 'sidebar.right.pane.tab', key: LEGACY_DRAWNIX_ID }, DrawnixPane)
        return () => {
          d1()
          d2()
          d3()
        }
      })

      slots.inject('sidebar.right.pane.tab.title', () => {
        const d1 = slots.register({ name: 'sidebar.right.pane.tab.title', key: DRAWNIX_ID }, DrawnixTitle)
        const d2 = slots.register({ name: 'sidebar.right.pane.tab.title', key: DRAWNIX_KIND }, DrawnixTitle)
        const d3 = slots.register({ name: 'sidebar.right.pane.tab.title', key: LEGACY_DRAWNIX_ID }, DrawnixTitle)
        return () => {
          d1()
          d2()
          d3()
        }
      })

      slots.inject('main', () => slots.register(
        {
          name: 'main',
          key: WHITEBOARD_PANEL_ID,
        },
        WhiteboardPanel,
      ))
      slots.inject('sidebar.panellist', () => slots.register(
        {
          name: 'sidebar.panellist',
          id: WHITEBOARD_PANEL_ID,
          order: 30,
          label: () => '白板',
        } as any,
        WhiteboardPanelIcon,
      ))

      slots.inject('sidebar.right.tab.document.actions', () => {
        return slots.register(
          {
            name: 'sidebar.right.tab.document.actions',
            id: 'dsh-drawnix-doc-action',
            inject: () => ({ ctx }),
          },
          OpenInDrawnixAction,
        )
      })

      slots.inject('sidebar.right.tab.document.unpreviewable', () => {
        return slots.register(
          {
            name: 'sidebar.right.tab.document.unpreviewable',
            id: 'dsh-drawnix-unpreviewable-action',
            inject: () => ({ ctx }),
          },
          OpenInDrawnixAction,
        )
      })
    }

    // 6. 右侧栏关闭清理 + 宿主唯一 SSE 监听（按 sessionId 精准路由，杜绝跨会话劫持与多 iframe 连接池耗尽）
    ctx.inject(['sidebarRight'], (srScope: any) => {
      const sidebarRight = (srScope.get ? srScope.get('sidebarRight') : srScope.sidebarRight) as SidebarRightApi | undefined
      if (!sidebarRight) return

      if (typeof sidebarRight.registerCloseHandler === 'function') {
        srScope.effect(() => {
          try {
            return sidebarRight.registerCloseHandler!(DRAWNIX_KIND, (_sessionId: string, tab: any) => {
              const closedId = tab?.id || tab?.tabId
              if (closedId) clearTabActivePath(closedId)
            })
          } catch {
            return () => {}
          }
        }, 'ui-sidebar-drawnix: cleanup tab storage on close')
      }

      if (typeof window !== 'undefined' && typeof EventSource !== 'undefined') {
        srScope.effect(() => {
          let sse: EventSource | null = null
          try {
            sse = new EventSource('/drawnix/api/events')
            const handleOpenBoard = (e: MessageEvent) => {
              try {
                const data = JSON.parse(e.data)
                if (!data || !data.path) return

                notifyMountedIframesRefreshList()

                const resourceUri = toDshResourceAddress(data.path)
                const mountedSessionId = typeof sidebarRight.mounted?.getSnapshot === 'function'
                  ? sidebarRight.mounted.getSnapshot()
                  : undefined

                if (data.sessionId) {
                  if (typeof sidebarRight.openResourceIn === 'function') {
                    sidebarRight.openResourceIn(data.sessionId, resourceUri)
                  } else if (mountedSessionId === data.sessionId && typeof sidebarRight.openResource === 'function') {
                    sidebarRight.openResource(resourceUri)
                  }
                } else if (mountedSessionId) {
                  if (typeof sidebarRight.openResource === 'function') {
                    sidebarRight.openResource(resourceUri)
                  } else if (typeof sidebarRight.openTab === 'function') {
                    sidebarRight.openTab(DRAWNIX_KIND, { params: { path: data.path } })
                  }
                }
              } catch (err) {
                console.warn('[dsh-drawnix] sse OPEN_BOARD dispatch error:', err)
              }
            }
            sse.addEventListener('OPEN_BOARD', handleOpenBoard)

            return () => {
              sse?.removeEventListener('OPEN_BOARD', handleOpenBoard)
              sse?.close()
            }
          } catch (err) {
            console.warn('[dsh-drawnix] failed to initialize SSE in client host:', err)
          }
        }, 'ui-sidebar-drawnix: sse event listener')
      }
    })
  } catch (e) {
    console.warn('[dsh-drawnix] slot registration failed', e)
  }
}
