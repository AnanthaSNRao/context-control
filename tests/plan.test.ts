import { expect, test } from 'claude-code/testing'
import type { ApiMessage, SessionMessage } from 'claude-code'

import { buildIndex } from '../src/model'
import { STUB_PREFIX, planPrune, resolveIds } from '../src/plan'

const big = 'x'.repeat(8000)
const img = (seed: string) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: btoa(`not-a-real-png-${seed}`) } })

// The same conversation as the API sees it (blocks) and as the compaction
// hook gets it (rows). Rows split the assistant response into a thinking-only
// row and a tool-use row, as a transcript may.
const api: ApiMessage[] = [
  { role: 'user', content: [{ type: 'text', text: 'see this screenshot' }, img('prompt')] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'plan: read the file, take a shot', signature: 'sig-1' },
      { type: 'tool_use', id: 'toolu_READ0001', name: 'Read', input: { file_path: '/repo/a.ts' } },
      { type: 'tool_use', id: 'toolu_SHOT0002', name: 'screenshot', input: {} },
    ],
  },
  {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'toolu_READ0001', content: big },
      { type: 'tool_result', tool_use_id: 'toolu_SHOT0002', content: [{ type: 'text', text: 'shot taken' }, img('shot')] },
    ],
  },
  { role: 'assistant', content: [{ type: 'thinking', thinking: 'it looks fine', signature: 'sig-2' }, { type: 'text', text: 'Looks fine.' }] },
  { role: 'user', content: [{ type: 'text', text: 'thanks' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Anytime.' }] },
]

const rows = (): SessionMessage[] => [
  { role: 'user', text: 'see this screenshot', toolUses: [], handle: 'h0' },
  { role: 'assistant', text: '', toolUses: [], handle: 'h1' }, // thinking-only row
  {
    role: 'assistant',
    text: '',
    toolUses: [
      { tool_use_id: 'toolu_READ0001', tool: 'Read', input: { file_path: '/repo/a.ts' } },
      { tool_use_id: 'toolu_SHOT0002', tool: 'screenshot', input: {} },
    ],
    handle: 'h2',
  },
  {
    role: 'user',
    text: '',
    toolUses: [],
    toolResults: [
      { tool_use_id: 'toolu_READ0001', text: big, isError: false },
      { tool_use_id: 'toolu_SHOT0002', text: 'shot taken', isError: false },
    ],
    handle: 'h3',
  },
  { role: 'assistant', text: 'Looks fine.', toolUses: [], handle: 'h4' },
  { role: 'user', text: 'thanks', toolUses: [], handle: 'h5' },
  { role: 'assistant', text: 'Anytime.', toolUses: [], handle: 'h6' },
]

const items = buildIndex(api).items
const idOf = (pred: (i: (typeof items)[number]) => boolean) => items.find(pred)?.id ?? 'missing'
const READ = 'toolu_READ0001'
const PROMPT_IMG = idOf(i => i.kind === 'image' && !i.parentId)
const SHOT_IMG = idOf(i => i.kind === 'image' && i.parentId === 'toolu_SHOT0002')
const THINK_1 = idOf(i => i.kind === 'thinking' && i.label.includes('plan'))
const THINK_2 = idOf(i => i.kind === 'thinking' && i.label.includes('fine'))

const plan = (targets: string[], opts: { pinned?: string[]; keepRecent?: number } = {}) =>
  planPrune({ rows: rows(), api, targets: new Set(targets), pinned: new Set(opts.pinned ?? []), keepRecent: opts.keepRecent ?? 2 })

test('a tool result becomes a stub; its pair and the other rows stay whole', () => {
  const before = rows()
  const p = planPrune({ rows: before, api, targets: new Set([READ]), pinned: new Set(), keepRecent: 2 })
  expect(p.pruned.map(i => i.id)).toEqual([READ])
  const results = p.messages[3]?.toolResults ?? []
  expect(results.length).toBe(2) // no tool_result removed
  expect(results[0]?.text.startsWith(STUB_PREFIX)).toBe(true)
  expect(results[0]?.text.includes('ctx_restore')).toBe(true)
  expect(p.messages[3]?.handle).toBe(undefined) // rebuilt
  expect(p.messages[2]).toBe(before[2]) // untouched: same object, handle kept
  expect(p.originals.find(o => o.id === READ)?.text).toBe(big)
  expect(p.tokensSaved > 1900).toBe(true)
})

test('stubbing a result drops the images in its row: reported as collateral and saved', () => {
  const p = plan([READ])
  expect(p.collateral.map(i => i.id)).toEqual([SHOT_IMG])
  const shot = p.messages[3]?.toolResults?.[1]?.text ?? ''
  expect(shot.startsWith('shot taken')).toBe(true) // its text stays
  expect(shot.includes('image')).toBe(true) // with a stub line for the image
  expect(p.originals.find(o => o.id === SHOT_IMG)?.image?.mediaType).toBe('image/png')
})

test('an image in a tool result: row rebuilt, stub line added, result text kept', () => {
  const p = plan([SHOT_IMG])
  expect(p.pruned.map(i => i.id)).toEqual([SHOT_IMG])
  expect(p.messages[3]?.toolResults?.[0]?.text).toBe(big) // the Read result untouched
  expect((p.messages[3]?.toolResults?.[1]?.text ?? '').includes(STUB_PREFIX)).toBe(true)
})

test('an image pasted in a prompt: the prompt keeps its words, gains a stub line', () => {
  const p = plan([PROMPT_IMG])
  expect(p.pruned.map(i => i.id)).toEqual([PROMPT_IMG])
  const text = p.messages[0]?.text ?? ''
  expect(text.startsWith('see this screenshot\n')).toBe(true)
  expect(text.includes(STUB_PREFIX)).toBe(true)
  expect(p.messages[0]?.handle).toBe(undefined)
})

test('thinking: its whole assistant run is rebuilt, the thinking-only row dropped', () => {
  const before = rows()
  const p = planPrune({ rows: before, api, targets: new Set([THINK_1]), pinned: new Set(), keepRecent: 2 })
  expect(p.pruned.map(i => i.id)).toEqual([THINK_1])
  expect(p.messages.length).toBe(before.length - 1)
  const toolUse = p.messages.find(m => m.toolUses.length > 0)
  expect(toolUse?.handle).toBe(undefined) // rebuilt, tool uses kept
  expect(toolUse?.toolUses.map(u => u.tool_use_id)).toEqual([READ, 'toolu_SHOT0002'])
  expect(p.originals[0]?.text).toBe('plan: read the file, take a shot')
})

test('a thinking block matched by its reply text', () => {
  const p = plan([THINK_2])
  expect(p.pruned.map(i => i.id)).toEqual([THINK_2])
  expect(p.messages.find(m => m.text === 'Looks fine.')?.handle).toBe(undefined)
})

test('pins: never pruned, and no rebuild may drop one', () => {
  // the pinned item itself
  expect(plan([READ], { pinned: [READ] }).skipped[0]?.reason).toBe('pinned')
  // stubbing READ would rebuild row 3 and drop the pinned screenshot
  const p = plan([READ], { pinned: [SHOT_IMG] })
  expect(p.pruned.length).toBe(0)
  expect((p.skipped[0]?.reason ?? '').startsWith('would also drop pinned')).toBe(true)
  expect(p.messages[3]?.handle).toBe('h3')
})

test('recent rows are protected; already-pruned items are not pruned again', () => {
  expect(plan([THINK_2], { keepRecent: 3 }).skipped[0]?.reason).toBe('among the most recent messages')
  const once = plan([READ])
  const stubbedApi: ApiMessage[] = api.map((m, i) =>
    i === 2
      ? { role: 'user', content: [{ type: 'tool_result', tool_use_id: READ, content: once.messages[3]?.toolResults?.[0]?.text ?? '' }] }
      : m,
  )
  const again = planPrune({ rows: once.messages, api: stubbedApi, targets: new Set([READ]), pinned: new Set(), keepRecent: 2 })
  expect(again.skipped[0]?.reason).toBe('already pruned')
})

test('an id the conversation does not hold is skipped, not guessed', () => {
  const p = plan(['toolu_NOPE'])
  expect(p.pruned.length).toBe(0)
  expect(p.messages.every((m, i) => m === rows()[i] || m.handle === rows()[i]?.handle)).toBe(true)
})

test('resolves short and full ids, reports unknown ones', () => {
  const r = resolveIds(['READ0001', 'toolu_SHOT0002', 'nope'], items)
  expect(r.hits.map(h => h.id)).toEqual([READ, 'toolu_SHOT0002'])
  expect(r.unknown).toEqual(['nope'])
})
