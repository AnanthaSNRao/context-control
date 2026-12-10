import { expect, test } from 'claude-code/testing'

import { DEFAULT_VIEW, nextFilter, paneRows, statusText, summarizeMarks } from '../src/ui/rows'
import type { CtxItem, Snap } from '../types'

const item = (id: string, kind: CtxItem['kind'], tokens: number, turn: number, extra: Partial<CtxItem> = {}): CtxItem => ({
  id,
  short: id.slice(-4),
  kind,
  tool: kind === 'tool-result' ? 'Read' : undefined,
  label: `label-${id}`,
  tokens,
  turn,
  msg: 0,
  isPruned: false,
  ...extra,
})

const items: CtxItem[] = [
  item('toolu_a', 'tool-result', 500, 1),
  item('th:b', 'thinking', 2000, 1),
  item('img:c', 'image', 1200, 2),
  item('toolu_d', 'tool-result', 9000, 3),
  item('toolu_e', 'tool-result', 300, 3, { isPruned: true }),
]

test('rows sort by size by default and keep order when asked', () => {
  const none = new Set<string>()
  expect(paneRows(items, DEFAULT_VIEW, none, none, 80).map(r => r.id)).toEqual(['toolu_d', 'th:b', 'img:c', 'toolu_a', 'toolu_e'])
  expect(paneRows(items, { ...DEFAULT_VIEW, sort: 'order' }, none, none, 80).map(r => r.id)).toEqual(items.map(i => i.id))
})

test('rows filter by kind, and the filter cycles through every kind', () => {
  const none = new Set<string>()
  expect(paneRows(items, { ...DEFAULT_VIEW, filter: 'image' }, none, none, 80).map(r => r.id)).toEqual(['img:c'])
  expect(nextFilter('all')).toBe('tool-result')
  expect(nextFilter('image')).toBe('all')
})

test('row glyphs show marked, pinned and pruned; lines clip to width', () => {
  const rows = paneRows(items, { ...DEFAULT_VIEW, sort: 'order' }, new Set(['toolu_a']), new Set(['th:b']), 80)
  expect(rows[0]?.text.startsWith('[x]')).toBe(true)
  expect(rows[1]?.text.startsWith('[P]')).toBe(true)
  expect(rows[2]?.text.startsWith('[ ]')).toBe(true)
  expect(rows[4]?.text.startsWith('[-]')).toBe(true)
  const narrow = paneRows(items, DEFAULT_VIEW, new Set(), new Set(), 20)
  expect(narrow.every(r => r.text.length <= 20)).toBe(true)
  expect(narrow[0]?.text.endsWith('…')).toBe(true)
})

test('mark summary: pins and pruned items never count; every kind applies', () => {
  const s = summarizeMarks(items, new Set(['toolu_a', 'toolu_d', 'th:b', 'img:c', 'toolu_e']), new Set(['th:b']))
  expect(s.count).toBe(3) // a, c, d (b pinned, e pruned)
  expect(s.tokens).toBe(500 + 9000 + 1200)
  expect(s.applicable.map(i => i.id)).toEqual(['toolu_a', 'img:c', 'toolu_d'])
  expect(s.pending).toBe(0)
})

test('status text carries fill, results, marks and cache', () => {
  const snap: Snap = {
    index: {
      items,
      turns: 3,
      totals: { toolResults: 9800, thinking: 2000, images: 1200, text: 500, all: 13500 },
      byTool: [],
      msgTokens: [],
    },
    usage: { window: 200_000, percent: 41, cache: { isWarm: true, msLeft: 120_000, ttl: '5m' } },
    at: 0,
  }
  expect(statusText(snap, new Set(['toolu_d']), new Set())).toBe('ctx 41% · results ≈9.8k · 1 marked ≈9.0k · warm 2m')
  expect(statusText(null, new Set(), new Set())).toBe(undefined)
})
