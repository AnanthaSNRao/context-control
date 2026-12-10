// Plain-text reports for /ctx. Pure: takes the index and a usage summary.
import type { ContextIndex, CtxItem, UsageSummary } from '../types'

export type { UsageSummary }

export const fmt = (n: number): string =>
  n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)

const kindName = (i: CtxItem): string => (i.kind === 'tool-result' ? i.tool ?? 'tool' : i.kind)

export function headline(usage: UsageSummary | undefined): string {
  if (!usage) return 'context-control'
  const used = usage.tokens !== undefined ? ` (≈${fmt(usage.tokens)} tok)` : ''
  const pct = usage.percent !== undefined ? `${usage.percent}% of ${fmt(usage.window)}${used}` : `window ${fmt(usage.window)}`
  const c = usage.cache
  const cache = !c
    ? ''
    : c.isWarm
      ? ` · cache warm${c.msLeft !== undefined ? `, ${Math.max(0, Math.round(c.msLeft / 60_000))}m left` : ''} (${c.ttl} TTL)`
      : ' · cache cold'
  return `context-control · ${pct}${cache}`
}

function categoryLine(usage: UsageSummary | undefined): string | undefined {
  const cats = usage?.categories?.filter(c => c.tokens > 0)
  if (!cats?.length) return undefined
  return '  ' + cats.map(c => `${c.name.toLowerCase()} ≈${fmt(c.tokens)}`).join(' · ')
}

function totalsLine(index: ContextIndex): string {
  const { totals, items } = index
  const n = (k: CtxItem['kind']) => items.filter(i => i.kind === k && !i.isPruned).length
  const pruned = items.filter(i => i.isPruned).length
  return (
    `  messages ≈${fmt(totals.all)}: tool results ≈${fmt(totals.toolResults)} (${n('tool-result')})` +
    ` · thinking ≈${fmt(totals.thinking)} (${n('thinking')})` +
    ` · images ≈${fmt(totals.images)} (${n('image')})` +
    ` · text ≈${fmt(totals.text)}` +
    (pruned ? ` · ${pruned} already pruned` : '')
  )
}

export function itemTable(items: readonly CtxItem[], turns: number): string[] {
  if (!items.length) return ['  (nothing to show)']
  const rows = items.map(i => [
    i.short,
    `≈${fmt(i.tokens)}`,
    kindName(i),
    turns ? `t${i.turn}` : '',
    i.label + (i.isError ? ' (error)' : ''),
  ])
  const header = ['id', 'tokens', 'kind', 'turn', 'what']
  const widths = header.map((h, c) => Math.max(h.length, ...rows.map(r => (r[c] ?? '').length)))
  const line = (r: string[]) =>
    '  ' + r.map((cell, c) => (c === r.length - 1 ? cell : c === 1 ? cell.padStart(widths[c] ?? 0) : cell.padEnd(widths[c] ?? 0))).join('  ')
  return [line(header), ...rows.map(line)]
}

const HELP =
  'More: /ctx all · /ctx tools · Prune: /ctx prune <id...> (tool results) · /ctx prune-thinking'

/** `/ctx`: headline, categories, totals, the largest `top` items. */
export function summaryReport(index: ContextIndex, usage: UsageSummary | undefined, top = 15): string {
  const live = index.items.filter(i => !i.isPruned).sort((a, b) => b.tokens - a.tokens)
  return [
    headline(usage),
    categoryLine(usage),
    totalsLine(index),
    '',
    `largest ${Math.min(top, live.length)} of ${live.length} items:`,
    ...itemTable(live.slice(0, top), index.turns),
    '',
    HELP,
  ]
    .filter((l): l is string => l !== undefined)
    .join('\n')
}

/** `/ctx all`: every item, in conversation order, up to `cap`. */
export function allReport(index: ContextIndex, usage: UsageSummary | undefined, cap = 200): string {
  const shown = index.items.slice(-cap)
  return [
    headline(usage),
    totalsLine(index),
    '',
    `${index.items.length > cap ? `newest ${cap} of ` : ''}${index.items.length} items, oldest first:`,
    ...itemTable(shown, index.turns),
    '',
    HELP,
  ].join('\n')
}

/** `/ctx tools`: tool-result tokens per tool. */
export function toolsReport(index: ContextIndex, usage: UsageSummary | undefined): string {
  const w = Math.max(4, ...index.byTool.map(r => r.tool.length))
  return [
    headline(usage),
    '',
    `  ${'tool'.padEnd(w)}  results  tokens`,
    ...index.byTool.map(r => `  ${r.tool.padEnd(w)}  ${String(r.count).padStart(7)}  ${('≈' + fmt(r.tokens)).padStart(6)}`),
    '',
    HELP,
  ].join('\n')
}
