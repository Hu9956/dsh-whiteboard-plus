import { generateId } from './theme.js'

const MAX_MINDMAP_DEPTH = 32
const MAX_MINDMAP_NODES = 2000

/**
 * Builds recursive mind_child nodes for Plait Mindmap with depth, total-node,
 * and reference-cycle guards.
 */
function buildMindChildren(children, depth = 0, state = { count: 0, visited: new WeakSet() }) {
  if (!Array.isArray(children) || children.length === 0 || depth >= MAX_MINDMAP_DEPTH || state.count >= MAX_MINDMAP_NODES) {
    return []
  }

  const result = []
  for (const child of children) {
    if (state.count >= MAX_MINDMAP_NODES) break
    if (child && typeof child === 'object') {
      if (state.visited.has(child)) continue
      state.visited.add(child)
    }
    state.count += 1

    let rawText = ''
    if (child && typeof child === 'object') {
      const t = child.text ?? child.topic
      rawText = typeof t === 'object' && t !== null
        ? (t.text ?? t.topic ?? JSON.stringify(t))
        : (t ?? '')
    } else if (child !== null && child !== undefined) {
      rawText = String(child)
    }
    const text = String(rawText).trim()
    const subChildren = child && typeof child === 'object' && Array.isArray(child.children) ? child.children : []

    result.push({
      id: generateId(),
      type: 'mind_child',
      data: {
        topic: {
          children: [
            {
              text: text || '分支主题',
            },
          ],
          type: 'paragraph',
        },
      },
      children: buildMindChildren(subChildren, depth + 1, state),
    })
  }
  return result
}

/**
 * Generates a standard Drawnix file containing an interactive Plait mindmap
 * @param {Object} options
 * @param {string} [options.title] Root topic title
 * @param {Object} options.root Root node tree { text, children }
 * @param {string} [options.layout] "right" | "standard"
 * @returns {Object} Complete .drawnix JSON object
 */
export function generateMindmap(rawOptions = {}) {
  const options = rawOptions && typeof rawOptions === 'object' ? rawOptions : {}
  const root = options.root && typeof options.root === 'object' ? options.root : {}
  const rawRootProp = root.text ?? root.topic ?? options.title ?? '中心主题'
  const rawRootText = typeof rawRootProp === 'object' && rawRootProp !== null
    ? (rawRootProp.text ?? rawRootProp.topic ?? '中心主题')
    : rawRootProp
  const rootText = String(rawRootText ?? '').trim() || '中心主题'
  const rootChildren = Array.isArray(root.children) ? root.children : []
  const layout = options.layout === 'standard' ? 'standard' : 'right'
  const state = { count: 0, visited: new WeakSet() }
  state.visited.add(root)

  const rootElement = {
    id: generateId(),
    type: 'mind',
    data: {
      topic: {
        children: [
          {
            text: rootText,
          },
        ],
        type: 'paragraph',
      },
    },
    children: buildMindChildren(rootChildren, 0, state),
    layout,
    points: [
      [ 0, 0 ],
    ],
  }

  return {
    type: 'drawnix',
    version: 1,
    source: 'dsh',
    children: [rootElement],
    viewport: {
      zoom: 1,
    },
  }
}
