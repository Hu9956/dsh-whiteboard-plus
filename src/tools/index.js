import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { writeFile, mkdir } from 'node:fs/promises'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { generateMindmap } from '../generator/mindmap.js'
import { generateFlowchart } from '../generator/flowchart.js'
import { isPathInside, realPathSmart, sanitizeFilename, toDisplayPath } from '../lib/paths.js'
import { atomicWriteFile } from '../lib/atomic-write.js'

function isBoardName(p) {
  const lower = String(p || '').toLowerCase()
  return lower.endsWith('.drawnix') || lower.endsWith('.drawnix.json')
}

function isExistingFile(p) {
  try { return statSync(p).isFile() } catch { return false }
}

function cleanStemFromTitle(rawTitle, fallbackStem) {
  const cleaned = String(rawTitle || '')
    .replace(/[\x00-\x1f<>:"/\\|?*&']/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallbackStem
  return cleaned
}

function ensureSafeLeafName(rawLeaf, fallbackName) {
  let safe = sanitizeFilename(rawLeaf)
  if (!safe) {
    safe = cleanStemFromTitle(basename(String(rawLeaf || '').replace(/\\/g, '/')), '')
  }
  if (!safe || safe === '.' || safe === '..') {
    safe = sanitizeFilename(fallbackName) || '白板.drawnix'
  }
  if (!isBoardName(safe)) {
    safe += '.drawnix'
  }
  return safe
}

/**
 * Resolves whiteboard target path: defaults to unified whiteboard store
 * (~/.dsh/whiteboards), keeps subdirectory structure, and never escapes
 * registered workspace roots or the library.
 */
function resolveTargetPath(rawPath, defaultName, ctx, getWorkspaces, sessionCwd, getWhiteboardDir, options = {}) {
  const fallbackName = ensureSafeLeafName(defaultName, '白板.drawnix')
  let name = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!name || name.includes('\0')) {
    name = fallbackName
  } else if (!isBoardName(name)) {
    name += '.drawnix'
  }

  const whiteboardDir =
    (typeof getWhiteboardDir === 'function' ? getWhiteboardDir() : null) ||
    resolve(process.env.DSH_WHITEBOARD_DIR || join(homedir(), '.dsh', 'whiteboards'))

  const workspaces = getWorkspaces(ctx)
  const allowedRoots = [whiteboardDir, ...workspaces.map(ws => ws?.path).filter(Boolean)]
  if (sessionCwd && !allowedRoots.includes(sessionCwd)) {
    allowedRoots.push(sessionCwd)
  }

  // LLM 偶尔会把绝对路径的首个 '/' 丢失（"Users/x/a.drawnix" 而非 "/Users/x/a.drawnix"）。
  // 注意：绝不能用 existsSync(dirname('/' + name))，因为 dirname('/Users/a.drawnix') === '/Users' 恒成立！
  // 只在候选本身确实是已存在文件，或落入已授权根内时才提升为绝对路径，否则保留为相对路径。
  if (!isAbsolute(name) && /^(Users|home)\//.test(name)) {
    const candidateAbs = '/' + name
    if (isExistingFile(candidateAbs) || allowedRoots.some(root => isPathInside(candidateAbs, root))) {
      name = candidateAbs
    }
  }

  // 绝对路径：必须在授权根内（realpath 已处理悬空/普通 symlink 逃逸），
  // 否则按既有策略降级到白板库内的安全同名文件。
  if (isAbsolute(name)) {
    const target = realPathSmart(name)
    if (target && allowedRoots.some(root => isPathInside(target, root))) {
      if (options.forCreate) {
        const safeLeaf = ensureSafeLeafName(basename(target), fallbackName)
        const sanitizedTarget = join(dirname(target), safeLeaf)
        if (allowedRoots.some(root => isPathInside(sanitizedTarget, root))) {
          return sanitizedTarget
        }
      } else {
        return target
      }
    }
    return resolve(whiteboardDir, ensureSafeLeafName(basename(target || name), fallbackName))
  }

  // 相对路径：保留子目录层级，落在白板库下；`..` 段或越界软链会被 isPathInside 拒绝
  // 并降级为库内安全同名文件。
  const candidate = resolve(whiteboardDir, name)
  if (isPathInside(candidate, whiteboardDir)) {
    if (options.forCreate) {
      const safeLeaf = ensureSafeLeafName(basename(candidate), fallbackName)
      const sanitizedCandidate = join(dirname(candidate), safeLeaf)
      if (isPathInside(sanitizedCandidate, whiteboardDir)) {
        return sanitizedCandidate
      }
    } else {
      return candidate
    }
  }
  return resolve(whiteboardDir, ensureSafeLeafName(basename(name), fallbackName))
}

/** Locate an existing .drawnix in whiteboard library or any registered workspace. */
function findExistingBoard(rawPath, ctx, getWorkspaces, sessionCwd, getWhiteboardDir) {
  const primary = resolveTargetPath(rawPath, '白板.drawnix', ctx, getWorkspaces, sessionCwd, getWhiteboardDir, { forCreate: false })
  if (isExistingFile(primary)) return primary
  if (!rawPath || typeof rawPath !== 'string' || isAbsolute(rawPath)) return primary

  // 回退搜索沿用 primary 的补后缀规则：原先直接用原始 rel，'package.json'、目录名都会命中
  // 并被广播成 OPEN_BOARD，而 'foo' 又找不到工作区里的 foo.drawnix。
  let rel = rawPath.trim().replace(/^[/\\]+/, '')
  if (!rel || rel.includes('\0')) return primary
  if (!isBoardName(rel)) rel += '.drawnix'
  const workspaces = getWorkspaces(ctx)
  const searchRoots = [sessionCwd, ...workspaces.map(ws => ws?.path)].filter(Boolean)
  for (const root of searchRoots) {
    // 先 realpath 再做包含校验，避免工作区内指向外部的符号链接；只接受普通文件
    const candidate = realPathSmart(resolve(root, rel))
    if (candidate && isExistingFile(candidate) && isPathInside(candidate, root)) {
      return candidate
    }
  }
  return primary
}

/** Shared write + broadcast + display-name pipeline for create/open tools. */
async function writeBoard(targetPath, boardData, broadcastEvent, options = {}) {
  const runWrite = async () => {
    // Create tools must never silently destroy an existing board. Callers can opt in
    // with overwrite:true when they explicitly intend to replace a file.
    if (options.overwrite !== true && existsSync(targetPath)) {
      throw new Error(`目标白板已存在，已中止覆盖：${toDisplayPath(targetPath)}。如需覆盖请设置 overwrite: true，或更换 filePath。`)
    }
    await mkdir(dirname(targetPath), { recursive: true })
    const data = JSON.stringify(boardData, null, 2)
    if (options.overwrite === true) {
      // 显式覆盖已有画板：走原子写入，写入中断不会截断原文件
      await atomicWriteFile(targetPath, data)
    } else {
      // 上面的 existsSync 与写入之间隔着 await，并行的同名工具调用会互相覆盖；
      // flag 'wx'（O_EXCL）让文件系统原子地拒绝已存在的文件。
      try {
        await writeFile(targetPath, data, { encoding: 'utf-8', flag: 'wx' })
      } catch (err) {
        if (err?.code === 'EEXIST') {
          throw new Error(`目标白板已存在，已中止覆盖：${toDisplayPath(targetPath)}。如需覆盖请设置 overwrite: true，或更换 filePath。`)
        }
        throw err
      }
    }
  }

  if (typeof options.withFileLock === 'function') {
    await options.withFileLock(targetPath, runWrite)
  } else {
    await runWrite()
  }

  const relPath = toDisplayPath(targetPath)
  if (typeof broadcastEvent === 'function') {
    const payload = {
      path: targetPath,
      relativePath: relPath,
      name: basename(targetPath),
    }
    if (options.sessionId) {
      payload.sessionId = options.sessionId
    }
    broadcastEvent('OPEN_BOARD', payload)
  }
  return { filePath: relPath, absolutePath: targetPath }
}

/** Build the shared `{ filePath, title }` parameter shape used by create tools. */
const FILE_PATH_PARAM = {
  type: 'string',
  description: '保存的文件名或相对路径（默认保存在统一白板库 ~/.dsh/whiteboards 下，也支持已注册工作区内的路径），例如 architecture.drawnix。若未指定后缀，自动补齐 .drawnix',
}

/** Shared overwrite guard: never destroy an existing board unless the caller opts in. */
const OVERWRITE_PARAM = {
  type: 'boolean',
  description: '目标白板已存在时是否允许覆盖，默认 false；为 false 会返回冲突错误，避免误删已有画板',
}

const SUCCESS_OUTPUT_PROPS = {
  success: { type: 'boolean' },
  filePath: { type: 'string' },
}

function buildMindNodeSchema(depth) {
  if (depth <= 0) {
    return {
      type: 'object',
      properties: {
        text: { type: 'string' },
        topic: { type: 'string' },
        children: { type: 'array' },
      },
    }
  }
  return {
    type: 'object',
    properties: {
      text: { type: 'string' },
      topic: { type: 'string' },
      children: {
        type: 'array',
        items: buildMindNodeSchema(depth - 1),
      },
    },
  }
}

function successRender(template) {
  return (args, value) => [{ type: 'text', text: template(value) }]
}

/**
 * Registers DSH Agent Whiteboard Tools
 */
export function registerWhiteboardTools(ctx, options = {}) {
  const { broadcastEvent, getWorkspaces, getWhiteboardDir, withFileLock } = options

  ctx.inject(['tools'], (toolsScope) => {
    const tools = toolsScope.tools
    if (!tools || typeof tools.register !== 'function') {
      return
    }

    const sessionCwdOf = (exec) => exec?.agent?.session?.header?.cwd || null
    const targetSessionIdOf = (exec) => {
      const header = exec?.agent?.session?.header
      if (header?.origin === 'subagent' && header?.parentSession) {
        return header.parentSession
      }
      return header?.id || exec?.agent?.session?.id || null
    }

    // 1. whiteboard_create_mindmap
    tools.register({
      name: 'whiteboard_create_mindmap',
      description: '生成交互式思维导图白板文件（.drawnix，默认存入白板库 ~/.dsh/whiteboards）并自动在当前会话右侧面板打开。适合头脑风暴、概念拆解、技术选型树、需求分类与功能大纲等树状发散结构。',
      parameters: {
        type: 'object',
        properties: {
          filePath: FILE_PATH_PARAM,
          title: { type: 'string', description: '思维导图中心主题标题，例如 "电商系统微服务架构"' },
          root: {
            type: 'object',
            description: '思维导图层级树对象',
            properties: {
              text: { type: 'string', description: '中心主题文本' },
              topic: { type: 'string', description: '中心主题文本（text 的兼容别名）' },
              children: {
                type: 'array',
                description: '子分支列表，每个节点包含 text 和可选的子 children',
                items: buildMindNodeSchema(3),
              },
            },
            required: ['text'],
          },
          layout: {
            type: 'string',
            enum: ['right', 'standard'],
            description: "思维导图展开方向：'right' (单侧右侧展开，默认) 或 'standard' (中心双侧发散)",
          },
          overwrite: OVERWRITE_PARAM,
        },
        required: ['root'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ...SUCCESS_OUTPUT_PROPS,
            absolutePath: { type: 'string' },
            message: { type: 'string' },
          },
          required: ['success', 'filePath'],
          additionalProperties: false,
        },
        render: successRender(v => `✅ 已成功生成思维导图并保存至白板库：\`${v.filePath}\`\n已自动在右侧面板唤起白板展示，可在画布中自由缩放、拖拽与继续编辑。`),
      },
      async execute(args, exec) {
        try {
          if (!args || typeof args !== 'object' || Array.isArray(args)) {
            throw new Error('参数必须为 JSON 对象')
          }
          if (!args.root || typeof args.root !== 'object' || Array.isArray(args.root)) {
            throw new Error('缺少有效的 root 思维导图根节点对象')
          }
          if (args.filePath !== undefined && typeof args.filePath !== 'string') {
            throw new Error('filePath 必须为字符串')
          }
          const defaultStem = cleanStemFromTitle(args.title || args.root.text || args.root.topic, '思维导图')
          const targetPath = resolveTargetPath(args.filePath, `${defaultStem}.drawnix`, ctx, getWorkspaces, sessionCwdOf(exec), getWhiteboardDir, { forCreate: true })
          const result = await writeBoard(targetPath, generateMindmap(args), broadcastEvent, {
            overwrite: args.overwrite === true,
            sessionId: targetSessionIdOf(exec),
            withFileLock,
          })
          return { success: true, ...result, message: `成功生成思维导图文件 ${result.filePath}` }
        } catch (err) {
          throw new Error(`生成思维导图失败: ${err.message}`)
        }
      },
    })

    // 2. whiteboard_create_flowchart
    tools.register({
      name: 'whiteboard_create_flowchart',
      description: '生成交互式架构图/流程图白板文件（.drawnix，默认存入白板库 ~/.dsh/whiteboards）并自动在当前会话右侧面板打开。适合微服务系统架构、业务处理流水线、调用拓扑、有向流程与状态机流转。',
      parameters: {
        type: 'object',
        properties: {
          filePath: FILE_PATH_PARAM,
          title: { type: 'string', description: '架构图大标题（可选，显示在图表顶部居中）' },
          direction: { type: 'string', enum: ['TB', 'LR'], description: "排版流向：'TB' (从上到下，默认) 或 'LR' (从左到右)" },
          nodes: {
            type: 'array',
            description: '图表中的节点列表',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: '节点唯一标识，例如 client, gateway, order_svc' },
                label: { type: 'string', description: '节点上显示的文字内容' },
                category: {
                  type: 'string',
                  enum: ['client', 'gateway', 'service', 'mq', 'storage', 'database', 'cache', 'decision', 'default'],
                  description: '节点语义类别（用于自动赋予现代专业主题配色与形状）',
                },
                shape: {
                  type: 'string',
                  enum: ['rectangle', 'roundRectangle', 'ellipse', 'diamond'],
                  description: '可选的显式形状覆盖',
                },
              },
              required: ['id', 'label'],
              additionalProperties: false,
            },
          },
          edges: {
            type: 'array',
            description: '节点之间的连线与关系',
            items: {
              type: 'object',
              properties: {
                from: { type: 'string', description: '源节点 ID' },
                to: { type: 'string', description: '目标节点 ID' },
                label: { type: 'string', description: '连线说明文字（可选，例如 "HTTP API", "发布事件"）' },
              },
              required: ['from', 'to'],
              additionalProperties: false,
            },
          },
          overwrite: OVERWRITE_PARAM,
        },
        required: ['nodes', 'edges'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ...SUCCESS_OUTPUT_PROPS,
            absolutePath: { type: 'string' },
            nodeCount: { type: 'integer' },
            edgeCount: { type: 'integer' },
          },
          required: ['success', 'filePath', 'nodeCount', 'edgeCount'],
          additionalProperties: false,
        },
        render: successRender(v => `✅ 已成功生成架构图并保存至白板库：\`${v.filePath}\`（包含 ${v.nodeCount} 个节点，${v.edgeCount} 条连线）\n已自动在右侧面板唤起白板展示，可在画布中自由缩放、拖拽与继续编辑。`),
      },
      async execute(args, exec) {
        try {
          if (!args || typeof args !== 'object' || Array.isArray(args)) {
            throw new Error('参数必须为 JSON 对象')
          }
          if (!Array.isArray(args.nodes)) {
            throw new Error('nodes 必须为数组')
          }
          if (!Array.isArray(args.edges)) {
            throw new Error('edges 必须为数组')
          }
          if (args.filePath !== undefined && typeof args.filePath !== 'string') {
            throw new Error('filePath 必须为字符串')
          }
          const defaultStem = cleanStemFromTitle(args.title, '系统架构图')
          const targetPath = resolveTargetPath(args.filePath, `${defaultStem}.drawnix`, ctx, getWorkspaces, sessionCwdOf(exec), getWhiteboardDir, { forCreate: true })
          const boardData = generateFlowchart(args)
          const result = await writeBoard(targetPath, boardData, broadcastEvent, {
            overwrite: args.overwrite === true,
            sessionId: targetSessionIdOf(exec),
            withFileLock,
          })
          const children = Array.isArray(boardData.children) ? boardData.children : []
          const emittedNodes = children.filter(el => el && el.type === 'geometry' && el.shape !== 'text').length
          const emittedEdges = children.filter(el => el && el.type === 'arrow-line').length
          return {
            success: true,
            ...result,
            nodeCount: emittedNodes,
            edgeCount: emittedEdges,
          }
        } catch (err) {
          throw new Error(`生成架构图失败: ${err.message}`)
        }
      },
    })

    // 3. whiteboard_open_board
    tools.register({
      name: 'whiteboard_open_board',
      description: '在右侧面板打开并聚焦已存在的白板文件（.drawnix）。',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: '白板库或工作区内的 .drawnix 白板文件名称或路径' },
        },
        required: ['filePath'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { ...SUCCESS_OUTPUT_PROPS, message: { type: 'string' } },
          required: ['success', 'filePath'],
          additionalProperties: false,
        },
        render: successRender(v => `✅ 已在右侧白板面板打开：\`${v.filePath}\``),
      },
      async execute(args, exec) {
        if (!args || typeof args !== 'object' || typeof args.filePath !== 'string' || !args.filePath.trim()) {
          throw new Error('缺少有效的 filePath 字符串参数')
        }
        const targetPath = findExistingBoard(args.filePath, ctx, getWorkspaces, sessionCwdOf(exec), getWhiteboardDir)
        if (!existsSync(targetPath)) {
          throw new Error(`找不到白板文件: ${args.filePath}`)
        }
        // 广播前再确认一次是白板文件（例如绝对路径传入了目录或其它类型文件）
        if (!isBoardName(targetPath) || !isExistingFile(targetPath)) {
          throw new Error(`不是白板文件（需要 .drawnix 或 .drawnix.json）: ${args.filePath}`)
        }
        const relPath = toDisplayPath(targetPath)
        const sessionId = targetSessionIdOf(exec)
        if (typeof broadcastEvent === 'function') {
          const payload = {
            path: targetPath,
            relativePath: relPath,
            name: basename(targetPath),
          }
          if (sessionId) {
            payload.sessionId = sessionId
          }
          broadcastEvent('OPEN_BOARD', payload)
        }
        return { success: true, filePath: relPath, message: `已在右侧白板面板打开 ${relPath}` }
      },
    })
  })
}
