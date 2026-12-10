// What the pane and the status line show, computed from plain state. Pure.
import type { CtxItem, PaneView, Snap } from '../../types'
import { fmt, headline } from '../report'

export const DEFAULT_VIEW: PaneView = { filter: 'all', sort: 'size', mode: 'mark' }

export const FILTERS: PaneView['filter'][] = ['all', 'tool-result', 'thinking', 'image']
export const FILTER_LABEL: Record<PaneView['filter'], string> = {
  all: 'all',
  'tool-result': 'tool results',
  thinking: 'thinking',
  image: 'images',
}

export const nextFilter = (f: PaneView['filter']): PaneView['filter'] =>
  FILTERS[(FILTERS.indexOf(f) + 1) % FILTERS.length] ?? 'all'

/** Kinds the Apply action can prune in this version. */
export const APPLICABLE: ReadonlySet<CtxItem['kind']> = new Set(['tool-result', 'thinking', 'image'])

export type Row = { id: string; text: string; isMarked: boolean; isPinned: boolean; isPruned: boolean }

const clip = (s: string, width: number): string =>
  width <= 1 ? '' : s.length > width ? `${s.slice(0, width - 1)}…` : s

/** The pane's list: filtered, sorted, one line each, clipped to `width`. */
export function paneRows(
  items: readonly CtxItem[],
  view: PaneView,
  marks: ReadonlySet<string>,
  pins: ReadonlySet<string>,
  width: number,
  cap = 300,
): Row[] {
  const shown = items.filter(i => view.filter === 'all' || i.kind === view.filter)
  const sorted = view.sort === 'size' ? [...shown].sort((a, b) => b.tokens - a.tokens) : shown
  const tokW = Math.max(5, ...sorted.slice(0, cap).map(i => fmt(i.tokens).length + 1))
  return sorted.slice(0, cap).map(i => {
    const isPinned = pins.has(i.id)
    const isMarked = marks.has(i.id)
    const glyph = i.isPruned ? '[-]' : isPinned ? '[P]' : isMarked ? '[x]' : '[ ]'
    const kind = i.kind === 'tool-result' ? i.tool ?? 'tool' : i.kind
    const line = `${glyph} ${`≈${fmt(i.tokens)}`.padStart(tokW)} ${kind.padEnd(9).slice(0, 9)} t${i.turn} ${i.label}`
    return { id: i.id, text: clip(line, width), isMarked, isPinned, isPruned: i.isPruned }
  })
}

export type MarkSummary = {
  count: number
  tokens: number
  /** Marked items Apply can prune now (tool results, not pinned, not already pruned). */
  applicable: CtxItem[]
  /** Marked items of kinds Apply doesn't handle yet. */
  pending: number
}

export function summarizeMarks(items: readonly CtxItem[], marks: ReadonlySet<string>, pins: ReadonlySet<string>): MarkSummary {
  const marked = items.filter(i => marks.has(i.id) && !i.isPruned && !pins.has(i.id))
  const applicable = marked.filter(i => APPLICABLE.has(i.kind))
  return {
    count: marked.length,
    tokens: marked.reduce((s, i) => s + i.tokens, 0),
    applicable,
    pending: marked.length - applicable.length,
  }
}

/** The pane's top line. */
export const paneHeader = (snap: Snap | null): string =>
  snap ? headline(snap.usage).replace(/^context-control · /, '') : 'reading context…'

/** The status-line entry: fill, the biggest prunable bucket, marks, cache. */
export function statusText(
  snap: Snap | null,
  marks: ReadonlySet<string>,
  pins: ReadonlySet<string>,
  note?: string,
): string | undefined {
  if (!snap) return note
  const parts: string[] = []
  const u = snap.usage
  parts.push(u?.percent !== undefined ? `ctx ${u.percent}%` : `ctx ≈${fmt(snap.index.totals.all)}`)
  parts.push(`results ≈${fmt(snap.index.totals.toolResults)}`)
  const m = summarizeMarks(snap.index.items, marks, pins)
  if (m.count) parts.push(`${m.count} marked ≈${fmt(m.tokens)}`)
  if (u?.cache) {
    const left = u.cache.msLeft !== undefined ? ` ${Math.max(0, Math.round(u.cache.msLeft / 60_000))}m` : ''
    parts.push(u.cache.isWarm ? `warm${left}` : 'cold')
  }
  if (note) parts.push(note)
  return parts.join(' · ')
}
