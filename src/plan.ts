// The prune plan: which conversation rows to rebuild so the targeted items
// leave the context, and what that costs. Pure: no `$`.
//
// A `session.compact` hook gets the conversation as rows (SessionMessage): a
// row handed back with its engine `handle` stays whole; one without is
// rebuilt from its role, text and tool blocks. Rows carry no thinking or
// image blocks, so rebuilding a row drops every thinking/image block it held:
//   - a tool result: replaced by a one-line stub (the pair stays intact);
//   - an image: its row is rebuilt, a stub line says what was there;
//   - thinking: its assistant run (the contiguous assistant rows of one
//     response) is rebuilt, rows left empty dropped.
// Items a rebuild drops that weren't targeted are "collateral": reported, and
// saved like the rest. A rebuild that would drop a pinned item is refused.
import type { ApiMessage, SessionMessage, ToolResultSummary } from 'claude-code'

import type { CtxItem } from '../types'
import { estimateTokens } from './estimate'
import { type Block, STUB_PREFIX, imageData, indexWithBlocks } from './model'

export { STUB_PREFIX }

/** What a pruned item was, saved before the prune so it can be restored. */
export type Original = {
  id: string
  short: string
  kind: CtxItem['kind']
  tool?: string
  label: string
  tokens: number
  /** A tool result's text, or a thinking block's reasoning. */
  text?: string
  /** An image's bytes. */
  image?: { mediaType: string; data: string }
}

export type PlanInput = {
  rows: readonly SessionMessage[]
  api: readonly ApiMessage[]
  /** Item ids to prune. */
  targets: ReadonlySet<string>
  pinned: ReadonlySet<string>
  /** Rows at the end never rebuilt. */
  keepRecent: number
}

export type Skip = { item: CtxItem; reason: string }

export type PlanResult = {
  messages: SessionMessage[]
  /** Targeted items that will leave the context. */
  pruned: CtxItem[]
  /** Untargeted items the same rebuilds drop. */
  collateral: CtxItem[]
  skipped: Skip[]
  /** Originals of pruned + collateral, to save before the prune lands. */
  originals: Original[]
  tokensSaved: number
}

export const stubFor = (item: Pick<CtxItem, 'kind' | 'tool' | 'label' | 'tokens' | 'short'>): string => {
  const what = item.kind === 'image' ? 'image' : `${item.tool ?? 'tool'} ${item.label}`
  return `${STUB_PREFIX}: ${what} · ≈${item.tokens} tok · id ${item.short} · ctx_restore to view]`
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const textOf = (m: ApiMessage): string =>
  (m.content as Block[]).filter(b => b.type === 'text').map(b => str(b.text)).join('\n').trim()

/** Drop the engine's handle (and row id) so the row is rebuilt from its parts. */
const bare = (m: SessionMessage): SessionMessage => {
  const { handle: _h, uuid: _u, ...rest } = m
  return rest
}

/** Where each item lives among the rows: the rows a rebuild must touch. */
export function locate(rows: readonly SessionMessage[], api: readonly ApiMessage[], items: readonly CtxItem[]) {
  const resultRow = new Map<string, number>()
  const useRow = new Map<string, number>()
  rows.forEach((r, i) => {
    for (const t of r.toolResults ?? []) resultRow.set(t.tool_use_id, i)
    for (const u of r.toolUses) useRow.set(u.tool_use_id, i)
  })

  // Contiguous assistant rows form a run: one response, however the rows split it.
  const runOf: number[] = []
  const runs: number[][] = []
  rows.forEach((r, i) => {
    if (r.role !== 'assistant') return void (runOf[i] = -1)
    if (i > 0 && rows[i - 1]?.role === 'assistant') {
      runOf[i] = runOf[i - 1] ?? -1
      runs[runs.length - 1]?.push(i)
    } else {
      runOf[i] = runs.length
      runs.push([i])
    }
  })

  // Prompt rows by text, in order, for images pasted into a prompt.
  const promptRows = rows.map((r, i) => ({ r, i })).filter(x => x.r.role === 'user' && !x.r.toolResults?.length)

  /** Rows each item's removal rebuilds, or undefined when it can't be found. */
  const unitOf = new Map<string, number[]>()
  for (const item of items) {
    const m = api[item.msg]
    if (item.kind === 'tool-result') {
      const row = resultRow.get(item.id)
      if (row !== undefined) unitOf.set(item.id, [row])
    } else if (item.kind === 'image' && item.parentId) {
      const row = resultRow.get(item.parentId)
      if (row !== undefined) unitOf.set(item.id, [row])
    } else if (item.kind === 'image' && m) {
      // nth prompt with this text ↔ nth prompt row with this text
      const text = textOf(m)
      const match = promptRows.filter(x => x.r.text.trim() === text)[countBefore(api, item.msg, text)]
      if (match) unitOf.set(item.id, [match.i])
    } else if (item.kind === 'thinking' && m) {
      const ids = (m.content as Block[]).filter(b => b.type === 'tool_use').map(b => str(b.id))
      let row = ids.map(id => useRow.get(id)).find(r => r !== undefined)
      if (row === undefined) {
        const text = textOf(m)
        if (text) row = rows.findIndex(r => r.role === 'assistant' && r.text.trim() === text)
      }
      const run = row !== undefined && row >= 0 ? runs[runOf[row] ?? -1] : undefined
      if (run) unitOf.set(item.id, run)
    }
  }
  return unitOf
}

/** How many user prompts before `msg` have exactly `text`. */
function countBefore(api: readonly ApiMessage[], msg: number, text: string): number {
  let n = 0
  for (let i = 0; i < msg; i++) {
    const m = api[i]
    if (m?.role === 'user' && !(m.content as Block[]).some(b => b.type === 'tool_result') && textOf(m) === text) n++
  }
  return n
}

function originalOf(item: CtxItem, block: Block | undefined, rows: readonly SessionMessage[]): Original {
  const base = { id: item.id, short: item.short, kind: item.kind, tool: item.tool, label: item.label, tokens: item.tokens }
  if (item.kind === 'tool-result') {
    const r = rows.flatMap(x => x.toolResults ?? []).find(t => t.tool_use_id === item.id)
    return { ...base, text: r?.text ?? '' }
  }
  if (item.kind === 'thinking') return { ...base, text: block?.type === 'thinking' ? str(block.thinking) : '(redacted thinking)' }
  const source = block?.source as { media_type?: unknown } | undefined
  return { ...base, image: { mediaType: str(source?.media_type) || 'image/png', data: block ? imageData(block) : '' } }
}

/** Plan the prune. Rows not touched are the same objects, handles intact. */
export function planPrune(input: PlanInput): PlanResult {
  const { rows, api, targets, pinned, keepRecent } = input
  const { index, blocks } = indexWithBlocks(api)
  const items = index.items
  const unitOf = locate(rows, api, items)
  const protectFrom = Math.max(0, rows.length - keepRecent)

  const skipped: Skip[] = []
  const chosen: CtxItem[] = []
  for (const item of items) {
    if (!targets.has(item.id)) continue
    const unit = unitOf.get(item.id)
    if (item.isPruned) skipped.push({ item, reason: 'already pruned' })
    else if (pinned.has(item.id)) skipped.push({ item, reason: 'pinned' })
    else if (!unit) skipped.push({ item, reason: "couldn't locate it in the conversation" })
    else if (unit.some(r => r >= protectFrom)) skipped.push({ item, reason: 'among the most recent messages' })
    else chosen.push(item)
  }

  // Everything each touched row loses when rebuilt.
  const lostBy = (rowsTouched: ReadonlySet<number>, tool: ReadonlySet<string>) =>
    items.filter(i => {
      if (i.isPruned) return false
      if (i.kind === 'tool-result') return tool.has(i.id)
      const unit = unitOf.get(i.id)
      return unit !== undefined && unit.some(r => rowsTouched.has(r))
    })

  // Refuse any unit whose rebuild would drop a pinned item.
  let accepted = chosen
  for (;;) {
    const touched = new Set(accepted.flatMap(i => unitOf.get(i.id) ?? []))
    const lost = lostBy(touched, new Set(accepted.filter(i => i.kind === 'tool-result').map(i => i.id)))
    const pinnedLost = lost.filter(i => pinned.has(i.id))
    if (!pinnedLost.length) break
    const badRows = new Set(pinnedLost.flatMap(i => unitOf.get(i.id) ?? []))
    const refused = accepted.filter(i => (unitOf.get(i.id) ?? []).some(r => badRows.has(r)))
    for (const item of refused) skipped.push({ item, reason: `would also drop pinned ${pinnedLost.map(p => p.short).join(', ')}` })
    accepted = accepted.filter(i => !refused.includes(i))
  }

  const stubResults = new Set(accepted.filter(i => i.kind === 'tool-result').map(i => i.id))
  const touched = new Set(accepted.flatMap(i => unitOf.get(i.id) ?? []))
  const lost = lostBy(touched, stubResults)
  const acceptedIds = new Set(accepted.map(i => i.id))
  const collateral = lost.filter(i => !acceptedIds.has(i.id))

  // Images to stub, by where their stub line goes.
  const imageStubsByResult = new Map<string, string[]>()
  const imageStubsByRow = new Map<number, string[]>()
  for (const i of lost) {
    if (i.kind !== 'image') continue
    if (i.parentId) imageStubsByResult.set(i.parentId, [...(imageStubsByResult.get(i.parentId) ?? []), stubFor(i)])
    else {
      const row = unitOf.get(i.id)?.[0]
      if (row !== undefined) imageStubsByRow.set(row, [...(imageStubsByRow.get(row) ?? []), stubFor(i)])
    }
  }

  const byId = new Map(items.map(i => [i.id, i]))
  const messages: SessionMessage[] = []
  rows.forEach((row, r) => {
    if (!touched.has(r)) return void messages.push(row)
    if (row.role === 'assistant') {
      const rebuilt = bare(row)
      // A row that held only thinking has nothing left to send.
      if (rebuilt.text === '' && rebuilt.toolUses.length === 0) return
      return void messages.push(rebuilt)
    }
    const toolResults: ToolResultSummary[] | undefined = row.toolResults?.map(t => {
      const item = byId.get(t.tool_use_id)
      const imgs = imageStubsByResult.get(t.tool_use_id) ?? []
      const text = stubResults.has(t.tool_use_id) && item ? stubFor(item) : t.text
      return { tool_use_id: t.tool_use_id, isError: t.isError, text: [text, ...imgs].join('\n') }
    })
    const extra = imageStubsByRow.get(r) ?? []
    const rebuilt: SessionMessage = { ...bare(row), text: [row.text, ...extra].filter(Boolean).join('\n') }
    messages.push(toolResults ? { ...rebuilt, toolResults } : rebuilt)
  })

  const gone = [...accepted, ...collateral]
  const stubTokens = gone.filter(i => i.kind !== 'thinking').reduce((s, i) => s + estimateTokens(stubFor(i)), 0)
  return {
    messages,
    pruned: accepted,
    collateral,
    skipped,
    originals: gone.map(i => originalOf(i, blocks.get(i.id), rows)),
    tokensSaved: Math.max(0, gone.reduce((s, i) => s + i.tokens, 0) - stubTokens),
  }
}

/** Resolve user-typed ids (short or full) to items of any kind. */
export function resolveIds<T extends { id: string; short: string }>(
  typed: readonly string[],
  items: readonly T[],
): { hits: T[]; unknown: string[] } {
  const hits: T[] = []
  const unknown: string[] = []
  for (const t of typed) {
    const hit = items.find(i => i.id === t || i.short === t)
    if (hit) hits.push(hit)
    else unknown.push(t)
  }
  return { hits, unknown }
}

export type RestoreResult = {
  messages: SessionMessage[]
  /** Tool-result ids whose original text is back in place. */
  restored: string[]
  skipped: { id: string; reason: string }[]
  /** Estimated tokens the restore adds back. */
  tokensAdded: number
}

/**
 * Put pruned tool results' original text back in place. A rebuilt row keeps
 * only text, so a row that still holds a live image is left alone (restoring
 * it would drop the image). Image stub lines in a restored result are kept.
 */
export function planRestore(input: {
  rows: readonly SessionMessage[]
  api: readonly ApiMessage[]
  /** Original text by tool_use_id. */
  texts: ReadonlyMap<string, string>
}): RestoreResult {
  const { rows, api, texts } = input
  const { index } = indexWithBlocks(api)
  const unitOf = locate(rows, api, index.items)
  const resultRow = new Map<string, number>()
  rows.forEach((r, i) => {
    for (const t of r.toolResults ?? []) resultRow.set(t.tool_use_id, i)
  })

  const skipped: { id: string; reason: string }[] = []
  const byRow = new Map<number, string[]>()
  for (const id of texts.keys()) {
    const row = resultRow.get(id)
    const current = row === undefined ? undefined : rows[row]?.toolResults?.find(t => t.tool_use_id === id)
    if (row === undefined || !current) {
      skipped.push({ id, reason: 'no longer in the conversation' })
      continue
    }
    if (!current.text.startsWith(STUB_PREFIX)) {
      skipped.push({ id, reason: 'not pruned' })
      continue
    }
    const liveImage = index.items.find(i => i.kind === 'image' && (unitOf.get(i.id) ?? []).includes(row))
    if (liveImage) {
      skipped.push({ id, reason: `restoring it would drop ${liveImage.short} in the same message` })
      continue
    }
    byRow.set(row, [...(byRow.get(row) ?? []), id])
  }

  const restored: string[] = []
  let tokensAdded = 0
  const messages = rows.map((row, r) => {
    const ids = byRow.get(r)
    if (!ids) return row
    const toolResults = (row.toolResults ?? []).map(t => {
      if (!ids.includes(t.tool_use_id)) return { tool_use_id: t.tool_use_id, isError: t.isError, text: t.text }
      const original = texts.get(t.tool_use_id) ?? ''
      const [stub = '', ...rest] = t.text.split('\n')
      const imageStubs = rest.filter(l => l.startsWith(STUB_PREFIX))
      restored.push(t.tool_use_id)
      tokensAdded += Math.max(0, estimateTokens(original) - estimateTokens(stub))
      return { tool_use_id: t.tool_use_id, isError: t.isError, text: [original, ...imageStubs].join('\n') }
    })
    return { ...bare(row), toolResults }
  })
  return { messages, restored, skipped, tokensAdded }
}
