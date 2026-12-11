// Plain-text reports for /ctx. Pure: takes the index and a usage summary.
import type { ContextIndex, CtxItem, UsageSummary } from '../types'
import type { Suggestion } from './suggest'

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
  'More: /ctx all · /ctx tools · /ctx suggest · /ctx open · Prune: /ctx prune <id...> · /ctx prune-thinking'

/** `/ctx`: headline, categories, totals, the largest `top` items. */
export function summaryReport(
  index: ContextIndex,
  usage: UsageSummary | undefined,
  top = 15,
  suggestions: readonly Suggestion[] = [],
): string {
  const live = index.items.filter(i => !i.isPruned).sort((a, b) => b.tokens - a.tokens)
  return [
    headline(usage),
    categoryLine(usage),
    totalsLine(index),
    suggestLine(suggestions),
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

/** `/ctx suggest`: what is likely safe to prune, and why. */
export function suggestReport(index: ContextIndex, list: readonly Suggestion[], usage: UsageSummary | undefined): string {
  if (!list.length) return `${headline(usage)}\n\nNo suggestions: nothing looks stale or oversized right now.`
  const byId = new Map(index.items.map(i => [i.id, i]))
  const rows = list.flatMap(s => {
    const item = byId.get(s.id)
    return item ? [{ ...item, label: `${item.label} — ${s.detail}` }] : []
  })
  const total = list.reduce((n, s) => n + s.tokens, 0)
  return [
    headline(usage),
    '',
    `${list.length} suggestion(s), ≈${fmt(total)} tok:`,
    ...itemTable(rows, index.turns),
    '',
    'Mark them all: /ctx suggest mark · or mark some: /ctx mark <id...> · then /ctx prune',
  ].join('\n')
}

/** The line /ctx adds under its totals when there are suggestions. */
export const suggestLine = (list: readonly Suggestion[]): string | undefined =>
  list.length ? `  suggested: ${list.length} item(s) ≈${fmt(list.reduce((n, s) => n + s.tokens, 0))} tok — /ctx suggest` : undefined

/** `/ctx history`: each prune, newest first, with what can still be undone. */
export function historyReport(
  applies: readonly { applyId: string; at: number; ids: string[]; restored?: Record<string, number> }[],
  entries: Readonly<Record<string, { short: string; kind: string; tokens: number }>>,
  now: number,
): string {
  if (!applies.length) return 'context-control: nothing pruned in this session yet.'
  const ago = (at: number) => {
    const m = Math.round((now - at) / 60_000)
    return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`
  }
  const lines = [...applies].reverse().map((a, i) => {
    const items = a.ids.map(id => entries[id]).filter((e): e is NonNullable<typeof e> => !!e)
    const tokens = items.reduce((s, e) => s + e.tokens, 0)
    const kinds = ['tool-result', 'thinking', 'image']
      .map(k => [k, items.filter(e => e.kind === k).length] as const)
      .filter(([, n]) => n)
      .map(([k, n]) => `${n} ${k === 'tool-result' ? 'result(s)' : k === 'image' ? 'image(s)' : 'thinking'}`)
      .join(', ')
    const back = Object.keys(a.restored ?? {}).length
    const state = back === 0 ? '' : back >= a.ids.filter(id => entries[id]?.kind === 'tool-result').length ? ' · undone' : ` · ${back} restored`
    return `  ${String(i + 1).padStart(2)}. ${ago(a.at).padEnd(9)} ${kinds} ≈${fmt(tokens)} tok · ${items.map(e => e.short).join(' ')}${state}`
  })
  return [
    'context-control · prunes in this session, newest first:',
    ...lines,
    '',
    'Undo the newest: /ctx undo · a given one: /ctx restore <n> · one item: /ctx restore <id>',
    'Tool results go back in place; images and thinking stay viewable with /ctx show <id> (and Claude can use ctx_restore).',
  ].join('\n')
}
