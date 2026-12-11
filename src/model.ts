// The context index: every prunable item in the conversation, read from the
// raw API messages (`$.session.messages({ as: "api" })`), which hold the
// thinking and image blocks the summarized rows leave out. Pure: no `$`.
import type { ApiMessage } from 'claude-code'

import type { ContextIndex, CtxItem, ItemKind } from '../types'
import { estimateTokens, imageTokens } from './estimate'

export type { ContextIndex, CtxItem, ItemKind } from '../types'

/** Matches the stub `src/context.ts` writes for a pruned tool result. */
export const STUB_PREFIX = '[pruned by context-control'

/** FNV-1a, 32-bit, hex: a short stable id for a block's content. */
export function hash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const oneLine = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/**
 * What makes two calls of a tool "the same", so a later one supersedes an
 * earlier one's result: the tool and its main input. A Read's line range is
 * its scope: a later full read covers any earlier range.
 */
export function callKey(tool: string, input: Record<string, unknown>): { key: string; scope: string } | undefined {
  const s = (k: string) => str(input[k]).trim()
  const n = (k: string) => (input[k] === undefined ? '' : String(input[k]))
  switch (tool) {
    case 'Read':
      return s('file_path') ? { key: `Read:${s('file_path')}`, scope: n('offset') || n('limit') ? `${n('offset')}+${n('limit')}` : '' } : undefined
    case 'Bash':
      return s('command') ? { key: `Bash:${s('command').replace(/\s+/g, ' ')}`, scope: '' } : undefined
    case 'Grep':
      return { key: `Grep:${s('pattern')}|${s('path')}|${s('glob')}|${s('type')}|${s('output_mode')}`, scope: '' }
    case 'Glob':
      return { key: `Glob:${s('pattern')}|${s('path')}`, scope: '' }
    case 'WebFetch':
      return s('url') ? { key: `WebFetch:${s('url')}|${s('prompt')}`, scope: '' } : undefined
    default:
      return undefined
  }
}

/** A short description of what a tool was called with. */
export function describeInput(tool: string, input: Record<string, unknown>): string {
  const raw =
    str(input.file_path) || str(input.command) || str(input.pattern) || str(input.url) ||
    str(input.query) || str(input.description) || str(input.path) || str(input.prompt)
  return oneLine(raw, 60) || tool
}

export const imageData = (b: Block): string => {
  const source = b.source as { type?: string; data?: unknown } | undefined
  return source?.type === 'base64' ? str(source.data) : ''
}

/** The readable text of a tool_result or thinking block ('' for anything else). */
export function blockText(b: Block): string {
  if (b.type === 'thinking') return str(b.thinking)
  if (b.type !== 'tool_result') return ''
  if (!Array.isArray(b.content)) return str(b.content)
  return (b.content as Block[]).filter(p => p.type === 'text').map(p => str(p.text)).join('\n')
}

/** A raw block, as the API spells it. */
export type Block = { type: string; [k: string]: unknown }

/**
 * Index the conversation, and keep each item's own raw block (a tool_result,
 * thinking or image block) for whoever needs its content: the prune plan
 * saves originals from it. Item tokens are raw estimates (see calibrate).
 */
export function indexWithBlocks(messages: readonly ApiMessage[]): { index: ContextIndex; blocks: Map<string, Block> } {
  const calls = new Map<string, { tool: string; input: Record<string, unknown> }>()
  const items: CtxItem[] = []
  const blocks = new Map<string, Block>()
  const seen = new Map<string, number>()
  let turn = 0
  let text = 0
  const msgTokens: number[] = []

  /** `base` the first time, `base.2`, `base.3`... for repeats (the same image pasted twice). */
  const unique = (base: string): string => {
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    return n === 1 ? base : `${base}.${n}`
  }

  const push = (item: CtxItem, block: Block) => {
    items.push(item)
    blocks.set(item.id, block)
  }

  const imageItem = (b: Block, msg: number, label: string, parent?: { id: string; tool: string }): CtxItem => {
    const data = imageData(b)
    const h = hash(data.slice(0, 4096) + data.length)
    const id = unique(`img:${h}`)
    const n = id.slice(`img:${h}`.length) // '' or '.2'
    return {
      id,
      short: `img-${h.slice(0, 6)}${n}`,
      kind: 'image',
      tool: parent?.tool,
      parentId: parent?.id,
      label,
      tokens: data ? imageTokens(data) : 0,
      turn: Math.max(turn, 1),
      msg,
      isPruned: false,
    }
  }

  messages.forEach((m, msg) => {
    const itemsBefore = items.length
    const textBefore = text
    const content = m.content as Block[]
    const isPrompt = m.role === 'user' && content.some(b => b.type === 'text') && !content.some(b => b.type === 'tool_result')
    if (isPrompt) turn++
    const t = Math.max(turn, 1)

    for (const b of content) {
      switch (b.type) {
        case 'text':
          text += estimateTokens(str(b.text))
          break
        case 'tool_use': {
          const input = (b.input ?? {}) as Record<string, unknown>
          calls.set(str(b.id), { tool: str(b.name), input })
          text += estimateTokens(JSON.stringify(input))
          break
        }
        case 'thinking':
        case 'redacted_thinking': {
          const body = b.type === 'thinking' ? str(b.thinking) : str(b.data)
          const h = hash(str(b.signature) || body)
          const id = unique(`th:${h}`)
          push(
            {
              id,
              short: `th-${h.slice(0, 6)}${id.slice(`th:${h}`.length)}`,
              kind: 'thinking',
              label: b.type === 'thinking' ? `"${oneLine(body, 50)}"` : '(redacted thinking)',
              tokens: estimateTokens(body),
              turn: t,
              msg,
              isPruned: false,
            },
            b,
          )
          break
        }
        case 'image':
          if (imageData(b)) {
            const item = imageItem(b, msg, 'image in prompt')
            push(item, b)
          }
          break
        case 'tool_result': {
          const id = str(b.tool_use_id)
          const call = calls.get(id)
          const tool = call?.tool ?? 'tool'
          const label = describeInput(tool, call?.input ?? {})
          const parts: Block[] = Array.isArray(b.content)
            ? (b.content as Block[])
            : [{ type: 'text', text: str(b.content) }]
          const body = parts.filter(p => p.type === 'text').map(p => str(p.text)).join('\n')
          const same = callKey(tool, call?.input ?? {})
          push(
            {
              id,
              short: id.slice(-8),
              kind: 'tool-result',
              tool,
              key: same?.key,
              scope: same?.scope,
              label,
              tokens: estimateTokens(body),
              turn: t,
              msg,
              isPruned: body.startsWith(STUB_PREFIX),
              isError: b.is_error === true ? true : undefined,
            },
            b,
          )
          for (const p of parts) {
            if (p.type === 'image' && imageData(p)) {
              const item = imageItem(p, msg, `image from ${tool} ${label}`, { id, tool })
              push(item, p)
            }
          }
          break
        }
        default:
          // documents and anything newer: count as text-sized so totals stay honest
          text += estimateTokens(JSON.stringify(b))
      }
    }
    msgTokens.push(text - textBefore + items.slice(itemsBefore).reduce((s, i) => s + i.tokens, 0))
  })

  const sum = (k: ItemKind) => items.filter(i => i.kind === k).reduce((s, i) => s + i.tokens, 0)
  const toolResults = sum('tool-result')
  const thinking = sum('thinking')
  const images = sum('image')

  const byToolMap = new Map<string, { tool: string; count: number; tokens: number }>()
  for (const i of items) {
    if (i.kind !== 'tool-result' || !i.tool) continue
    const row = byToolMap.get(i.tool) ?? { tool: i.tool, count: 0, tokens: 0 }
    row.count++
    row.tokens += i.tokens
    byToolMap.set(i.tool, row)
  }

  return {
    index: {
      items,
      turns: turn,
      totals: { toolResults, thinking, images, text, all: toolResults + thinking + images + text },
      byTool: [...byToolMap.values()].sort((a, b) => b.tokens - a.tokens),
      msgTokens,
    },
    blocks,
  }
}

/** Index the conversation. Item tokens are raw estimates (see estimate.ts calibrate). */
export function buildIndex(messages: readonly ApiMessage[]): ContextIndex {
  return indexWithBlocks(messages).index
}

/** The index with every estimate multiplied by `scale` (from calibrate). */
export function scaleIndex(index: ContextIndex, scale: number): ContextIndex {
  if (scale === 1) return index
  const s = (n: number) => Math.round(n * scale)
  const { totals } = index
  return {
    ...index,
    items: index.items.map(i => ({ ...i, tokens: s(i.tokens) })),
    totals: {
      toolResults: s(totals.toolResults),
      thinking: s(totals.thinking),
      images: s(totals.images),
      text: s(totals.text),
      all: s(totals.all),
    },
    byTool: index.byTool.map(r => ({ ...r, tokens: s(r.tokens) })),
    msgTokens: index.msgTokens.map(s),
  }
}
