import { expect, test } from 'claude-code/testing'
import type { ApiMessage, SessionMessage } from 'claude-code'

import { restoreCost } from '../src/cost'
import { emptyIndex, findApply, markRestored, mergeIndex, restorable, undoTarget } from '../src/offload'
import { STUB_PREFIX, planPrune, planRestore, type Original } from '../src/plan'
import { historyReport } from '../src/report'

const big = 'x'.repeat(8000)
const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: btoa('shot-bytes') } }

// Two results in one message: a Read, and a screenshot with an image.
const api: ApiMessage[] = [
  { role: 'user', content: [{ type: 'text', text: 'go' }] },
  {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 'toolu_READ0001', name: 'Read', input: { file_path: '/a.ts' } },
      { type: 'tool_use', id: 'toolu_SHOT0002', name: 'screenshot', input: {} },
    ],
  },
  {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'toolu_READ0001', content: big },
      { type: 'tool_result', tool_use_id: 'toolu_SHOT0002', content: [{ type: 'text', text: 'shot' }, img] },
    ],
  },
  { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
  { role: 'user', content: [{ type: 'text', text: 'next' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'sure' }] },
]
const rows = (): SessionMessage[] => [
  { role: 'user', text: 'go', toolUses: [], handle: 'h0' },
  {
    role: 'assistant',
    text: '',
    toolUses: [
      { tool_use_id: 'toolu_READ0001', tool: 'Read', input: { file_path: '/a.ts' } },
      { tool_use_id: 'toolu_SHOT0002', tool: 'screenshot', input: {} },
    ],
    handle: 'h1',
  },
  {
    role: 'user',
    text: '',
    toolUses: [],
    toolResults: [
      { tool_use_id: 'toolu_READ0001', text: big, isError: false },
      { tool_use_id: 'toolu_SHOT0002', text: 'shot', isError: false },
    ],
    handle: 'h2',
  },
  { role: 'assistant', text: 'ok', toolUses: [], handle: 'h3' },
  { role: 'user', text: 'next', toolUses: [], handle: 'h4' },
  { role: 'assistant', text: 'sure', toolUses: [], handle: 'h5' },
]

/** The API view after a prune: tool results as the pruned rows say, images gone. */
function apiAfter(pruned: readonly SessionMessage[]): ApiMessage[] {
  const results = pruned[2]?.toolResults ?? []
  return api.map((m, i) =>
    i === 2 ? { role: 'user', content: results.map(r => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })) } : m,
  )
}

test('prune then restore: the original text is back, the image stub stays', () => {
  const pruned = planPrune({ rows: rows(), api, targets: new Set(['toolu_READ0001']), pinned: new Set(), keepRecent: 2 })
  expect(pruned.messages[2]?.toolResults?.[0]?.text.startsWith(STUB_PREFIX)).toBe(true)

  const r = planRestore({ rows: pruned.messages, api: apiAfter(pruned.messages), texts: new Map([['toolu_READ0001', big]]) })
  expect(r.restored).toEqual(['toolu_READ0001'])
  expect(r.messages[2]?.toolResults?.[0]?.text).toBe(big)
  // the screenshot's own image stub, added by the prune, is still there
  expect((r.messages[2]?.toolResults?.[1]?.text ?? '').includes(STUB_PREFIX)).toBe(true)
  expect(r.tokensAdded > 1900).toBe(true)
  expect(r.messages[0]).toBe(pruned.messages[0]) // untouched rows stay the same objects
})

test('a stubbed result keeps the image stub lines added under it', () => {
  const stubbed: SessionMessage[] = rows().map((m, i) =>
    i === 2
      ? {
          ...m,
          toolResults: [
            { tool_use_id: 'toolu_READ0001', isError: false, text: `${STUB_PREFIX}: Read /a.ts]\n${STUB_PREFIX}: image · id img-1]` },
            { tool_use_id: 'toolu_SHOT0002', isError: false, text: 'shot' },
          ],
        }
      : m,
  )
  const noImages = apiAfter(stubbed)
  const r = planRestore({ rows: stubbed, api: noImages, texts: new Map([['toolu_READ0001', 'original']]) })
  expect(r.messages[2]?.toolResults?.[0]?.text).toBe(`original\n${STUB_PREFIX}: image · id img-1]`)
})

test('restore is refused where it would drop a live image in the same message', () => {
  const stubbed: SessionMessage[] = rows().map((m, i) =>
    i === 2
      ? { ...m, toolResults: [{ tool_use_id: 'toolu_READ0001', isError: false, text: `${STUB_PREFIX}: Read /a.ts]` }, m.toolResults?.[1] ?? { tool_use_id: '', text: '', isError: false }] }
      : m,
  )
  // the API view still has the screenshot's image
  const r = planRestore({ rows: stubbed, api, texts: new Map([['toolu_READ0001', big]]) })
  expect(r.restored.length).toBe(0)
  expect((r.skipped[0]?.reason ?? '').startsWith('restoring it would drop img-')).toBe(true)
  expect(r.messages[2]?.handle).toBe('h2')
})

test('not pruned, or gone from the conversation: skipped with a reason', () => {
  const r = planRestore({ rows: rows(), api: apiAfter(rows()), texts: new Map([['toolu_READ0001', big], ['toolu_GONE', 'x']]) })
  expect(r.skipped.map(s => s.reason).sort()).toEqual(['no longer in the conversation', 'not pruned'])
})

const o = (id: string, kind: Original['kind'] = 'tool-result'): Original => ({ id, short: id.slice(-4), kind, label: id, tokens: 100 })

test('undo picks the newest prune with tool results left; restores are recorded', () => {
  let idx = mergeIndex(emptyIndex(), [o('toolu_a'), o('th:b', 'thinking')], 'a1', 10)
  idx = mergeIndex(idx, [o('img:c', 'image')], 'a2', 20)
  // a2 has only an image: nothing to put back in place, so undo goes to a1
  expect(undoTarget(idx)?.applyId).toBe('a1')
  expect(restorable(idx, idx.applies[0] ?? { applyId: '', at: 0, ids: [] })).toEqual(['toolu_a'])
  idx = markRestored(idx, ['toolu_a'], 30)
  expect(idx.applies[0]?.restored).toEqual({ toolu_a: 30 })
  expect(undoTarget(idx)).toBe(undefined)
  expect(findApply(idx, '1')?.applyId).toBe('a2') // 1 = newest
  expect(findApply(idx, 'a1')?.applyId).toBe('a1')
})

test('history lists prunes newest first and shows what was undone', () => {
  let idx = mergeIndex(emptyIndex(), [o('toolu_a')], 'a1', 0)
  idx = mergeIndex(idx, [o('toolu_b'), o('img:c', 'image')], 'a2', 60_000 * 30)
  idx = markRestored(idx, ['toolu_a'], 60_000 * 31)
  const text = historyReport(idx.applies, idx.items, 60_000 * 90)
  const lines = text.split('\n')
  expect(lines[1]?.includes('1 result(s), 1 image(s)')).toBe(true)
  expect(lines[1]?.includes('1h ago')).toBe(true)
  expect(lines[2]?.endsWith('· undone')).toBe(true)
})

test('restore cost: warm re-caches the tail plus what returns; cold only adds', () => {
  const index = { msgTokens: [1000, 1000, 1000, 1000] }
  const warm = restoreCost(index, [{ msg: 2, tokens: 500 }], { isWarm: true, ttl: '5m' })
  expect(warm.extraNow).toBe(Math.round(2500 * 1.25 - 2000 * 0.1))
  const cold = restoreCost(index, [{ msg: 2, tokens: 500 }], { isWarm: false, ttl: '5m' })
  expect(cold.extraNow).toBe(625)
  expect(cold.line.startsWith('cache cold')).toBe(true)
})
