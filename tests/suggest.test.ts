import { expect, test } from 'claude-code/testing'
import type { ApiMessage } from 'claude-code'

import { buildIndex, callKey } from '../src/model'
import { STUB_PREFIX } from '../src/plan'
import { suggest, suggestedTokens } from '../src/suggest'
import { DEFAULT_VIEW, paneRows } from '../src/ui/rows'

let n = 0
const id = () => `toolu_${String(++n).padStart(8, '0')}`

/** One turn: a prompt, then each call with its result. */
function turn(prompt: string, calls: { name: string; input: Record<string, unknown>; out: string | unknown[]; thinking?: string }[]): ApiMessage[] {
  const msgs: ApiMessage[] = [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
  for (const c of calls) {
    const i = id()
    msgs.push({
      role: 'assistant',
      content: [
        ...(c.thinking ? [{ type: 'thinking', thinking: c.thinking, signature: `sig-${i}` }] : []),
        { type: 'tool_use', id: i, name: c.name, input: c.input },
      ],
    })
    msgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: i, content: c.out }] })
  }
  return msgs
}

const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: btoa('shot-bytes') } }

const api: ApiMessage[] = [
  ...turn('t1', [
    { name: 'Read', input: { file_path: '/a.ts' }, out: 'a'.repeat(400), thinking: 'first I read a.ts' },
    { name: 'Read', input: { file_path: '/big.ts', offset: 1, limit: 50 }, out: 'b'.repeat(400) },
    { name: 'Bash', input: { command: 'npm  test' }, out: 'FAIL '.repeat(100) },
    { name: 'Grep', input: { pattern: 'foo' }, out: 'x'.repeat(10_000) },
    { name: 'TodoWrite', input: { todos: [] }, out: 't'.repeat(10_000) },
    { name: 'screenshot', input: {}, out: [{ type: 'text', text: 'shot' }, img] },
  ]),
  ...turn('t2', [
    { name: 'Read', input: { file_path: '/a.ts' }, out: 'a'.repeat(420) }, // supersedes t1's read
    { name: 'Read', input: { file_path: '/big.ts' }, out: 'B'.repeat(4000) }, // full read covers the range
    { name: 'Bash', input: { command: 'npm test' }, out: 'PASS' }, // same command, whitespace aside
  ]),
  ...turn('t3', []),
  ...turn('t4', [{ name: 'Read', input: { file_path: '/new.ts' }, out: 'n'.repeat(20_000), thinking: 'fresh thought' }]),
]
const index = buildIndex(api)
const byLabel = (label: string, turnNo: number) => index.items.find(i => i.label === label && i.turn === turnNo)?.id ?? 'missing'

test('call keys: same call → same key; a Read range is its scope', () => {
  expect(callKey('Read', { file_path: '/a.ts' })).toEqual({ key: 'Read:/a.ts', scope: '' })
  expect(callKey('Read', { file_path: '/a.ts', offset: 10, limit: 5 })?.scope).toBe('10+5')
  expect(callKey('Bash', { command: 'npm   test' })?.key).toBe(callKey('Bash', { command: 'npm test' })?.key)
  expect(callKey('Edit', { file_path: '/a.ts' })).toBe(undefined)
})

test('superseded: a later same call, or a full read covering an earlier range', () => {
  const list = suggest(index, new Set(), new Set())
  const reasons = new Map(list.map(s => [s.id, s.reason]))
  expect(reasons.get(byLabel('/a.ts', 1))).toBe('superseded')
  expect(reasons.get(byLabel('/big.ts', 1))).toBe('superseded')
  expect(reasons.get(byLabel('npm test', 1))).toBe('superseded')
  expect(reasons.has(byLabel('/a.ts', 2))).toBe(false) // the newest copy stays
  expect(list.find(s => s.id === byLabel('/a.ts', 1))?.detail).toBe('Read ran again at t2')
})

test('large and old results, old images and old thinking are suggested; recent ones are not', () => {
  const reasons = new Map(suggest(index, new Set(), new Set()).map(s => [s.id, s.reason]))
  expect(reasons.get(byLabel('foo', 1))).toBe('large') // 2.5k tok, 3 turns old
  expect(reasons.get(index.items.find(i => i.kind === 'image')?.id ?? '')).toBe('old-image')
  expect(reasons.get(index.items.find(i => i.kind === 'thinking' && i.turn === 1)?.id ?? '')).toBe('old-thinking')
  expect(reasons.has(byLabel('/new.ts', 4))).toBe(false) // the turn under way
  expect(reasons.has(index.items.find(i => i.kind === 'thinking' && i.turn === 4)?.id ?? '')).toBe(false)
})

test('never suggested: decision tools, pinned, marked, pruned', () => {
  const todo = index.items.find(i => i.tool === 'TodoWrite')?.id ?? ''
  const aRead = byLabel('/a.ts', 1)
  const grep = byLabel('foo', 1)
  const list = suggest(index, new Set([grep]), new Set([aRead]))
  const ids = new Set(list.map(s => s.id))
  expect(ids.has(todo)).toBe(false)
  expect(ids.has(aRead)).toBe(false)
  expect(ids.has(grep)).toBe(false)

  const pruned = buildIndex(
    api.map(m =>
      m.role === 'user' && (m.content[0] as { tool_use_id?: string })?.tool_use_id === grep
        ? { role: 'user', content: [{ type: 'tool_result', tool_use_id: grep, content: `${STUB_PREFIX}: …]` }] }
        : m,
    ),
  )
  expect(suggest(pruned, new Set(), new Set()).some(s => s.id === grep)).toBe(false)
})

test('a pruned newer copy does not make the older one superseded', () => {
  const newer = byLabel('/a.ts', 2)
  const stubbed = buildIndex(
    api.map(m =>
      m.role === 'user' && (m.content[0] as { tool_use_id?: string })?.tool_use_id === newer
        ? { role: 'user', content: [{ type: 'tool_result', tool_use_id: newer, content: `${STUB_PREFIX}: …]` }] }
        : m,
    ),
  )
  const reasons = new Map(suggest(stubbed, new Set(), new Set()).map(s => [s.id, s.reason]))
  expect(reasons.get(byLabel('/a.ts', 1))).toBe(undefined)
})

test('the largest threshold is a setting; suggestions sort by size', () => {
  const strict = suggest(index, new Set(), new Set(), { largeTokens: 50_000, olderThanTurns: 3, imageTurns: 2 })
  expect(strict.some(s => s.reason === 'large')).toBe(false)
  const list = suggest(index, new Set(), new Set())
  expect(list.every((s, i) => i === 0 || (list[i - 1]?.tokens ?? 0) >= s.tokens)).toBe(true)
  expect(suggestedTokens(list)).toBe(list.reduce((t, s) => t + s.tokens, 0))
})

test('the pane shows suggestions as [?] with their reason, and can filter to them', () => {
  const list = suggest(index, new Set(), new Set())
  const map = new Map(list.map(s => [s.id, s.reason]))
  const rows = paneRows(index.items, { ...DEFAULT_VIEW, filter: 'suggested' }, new Set(), new Set(), 120, map)
  expect(rows.length).toBe(list.length)
  expect(rows.every(r => r.text.startsWith('[?]') && r.isSuggested)).toBe(true)
  expect(rows.some(r => r.text.endsWith('(superseded)'))).toBe(true)
})
