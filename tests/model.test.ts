import { expect, test } from 'claude-code/testing'
import type { ApiMessage } from 'claude-code'

import { calibrate, imageSize, imageTokensForSize, IMAGE_FALLBACK_TOKENS } from '../src/estimate'
import { buildIndex, scaleIndex, STUB_PREFIX } from '../src/model'
import { allReport, fmt, headline, summaryReport, toolsReport } from '../src/report'

/** A minimal PNG header (signature + IHDR) for a w×h image, base64. */
function pngBase64(w: number, h: number): string {
  const b = new Uint8Array(33)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  const put32 = (i: number, v: number) => b.set([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255], i)
  put32(16, w)
  put32(20, h)
  let s = ''
  for (const x of b) s += String.fromCharCode(x)
  return btoa(s)
}

/** A minimal JPEG: SOI, an APP0 segment, then SOF0 with h×w. */
function jpegBase64(w: number, h: number): string {
  const bytes = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0, 0, 0]
  return btoa(String.fromCharCode(...bytes))
}

const convo = (): ApiMessage[] => [
  { role: 'user', content: [{ type: 'text', text: 'look at this' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngBase64(1000, 750) } }] },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'I should read the file first. '.repeat(20), signature: 'sig-1' },
      { type: 'tool_use', id: 'toolu_READ0001', name: 'Read', input: { file_path: '/repo/big.ts' } },
      { type: 'tool_use', id: 'toolu_SHOT0002', name: 'screenshot', input: {} },
    ],
  },
  {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'toolu_READ0001', content: 'y'.repeat(4000) },
      {
        type: 'tool_result',
        tool_use_id: 'toolu_SHOT0002',
        content: [{ type: 'text', text: 'shot' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpegBase64(800, 600) } }],
      },
    ],
  },
  { role: 'assistant', content: [{ type: 'text', text: 'Read it.' }, { type: 'tool_use', id: 'toolu_BASH0003', name: 'Bash', input: { command: 'npm   test' } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_BASH0003', content: `${STUB_PREFIX}: Bash npm test · ≈900 tok · id BASH0003]` , is_error: true }] },
  { role: 'user', content: [{ type: 'text', text: 'next question' }] },
]

test('image sizes are read from PNG and JPEG headers', () => {
  expect(imageSize(pngBase64(1000, 750))).toEqual({ width: 1000, height: 750 })
  expect(imageSize(jpegBase64(800, 600))).toEqual({ width: 800, height: 600 })
  expect(imageSize(btoa('not an image at all, really'))).toBe(undefined)
})

test('image tokens follow w·h/750 with downscaling', () => {
  expect(imageTokensForSize(750, 100)).toBe(100)
  // 3136×3136 → long edge 1568 → then capped near 1.15MP
  expect(imageTokensForSize(3136, 3136) <= Math.ceil(1_150_000 / 750)).toBe(true)
  expect(imageTokensForSize(0, 10)).toBe(IMAGE_FALLBACK_TOKENS)
})

test('indexes tool results, thinking and images (prompt and inside a result)', () => {
  const idx = buildIndex(convo())
  const kinds = idx.items.map(i => i.kind)
  expect(kinds).toEqual(['image', 'thinking', 'tool-result', 'tool-result', 'image', 'tool-result'])

  const read = idx.items.find(i => i.id === 'toolu_READ0001')
  expect(read?.tool).toBe('Read')
  expect(read?.label).toBe('/repo/big.ts')
  expect(read?.tokens).toBe(1000)
  expect(read?.turn).toBe(1)

  const shotImg = idx.items.filter(i => i.kind === 'image')[1]
  expect(shotImg?.parentId).toBe('toolu_SHOT0002')
  expect(shotImg?.tokens).toBe(640) // 800·600/750

  const bash = idx.items.find(i => i.id === 'toolu_BASH0003')
  expect(bash?.isPruned).toBe(true)
  expect(bash?.isError).toBe(true)

  const th = idx.items.find(i => i.kind === 'thinking')
  expect(th?.short.startsWith('th-')).toBe(true)
  expect(idx.turns).toBe(2)
})

test('ids are stable across re-reads', () => {
  const a = buildIndex(convo()).items.map(i => i.id)
  const b = buildIndex(convo()).items.map(i => i.id)
  expect(a).toEqual(b)
})

test('totals and per-tool rows add up', () => {
  const idx = buildIndex(convo())
  const t = idx.totals
  expect(t.all).toBe(t.toolResults + t.thinking + t.images + t.text)
  expect(t.images).toBe(idx.items.filter(i => i.kind === 'image').reduce((s, i) => s + i.tokens, 0))
  expect(idx.byTool[0]?.tool).toBe('Read')
})

test('calibration scales estimates toward the engine figure, clamped', () => {
  expect(calibrate(1000, 1500)).toBe(1.5)
  expect(calibrate(1000, 10_000)).toBe(2)
  expect(calibrate(1000, undefined)).toBe(1)
  const idx = scaleIndex(buildIndex(convo()), 2)
  expect(idx.items.find(i => i.id === 'toolu_READ0001')?.tokens).toBe(2000)
})

test('reports render headline, largest items and per-tool view', () => {
  const idx = buildIndex(convo())
  const usage = { tokens: 124_000, window: 200_000, percent: 62, cache: { isWarm: true, msLeft: 180_000, ttl: '5m' } }
  expect(headline(usage)).toBe('context-control · 62% of 200k (≈124k tok) · cache warm, 3m left (5m TTL)')
  expect(fmt(1234)).toBe('1.2k')

  const summary = summaryReport(idx, usage)
  expect(summary.includes('READ0001')).toBe(true)
  expect(summary.includes('1 already pruned')).toBe(true)
  expect(summary.split('\n').some(l => l.includes('BASH0003'))).toBe(false) // pruned items not listed as largest

  expect(allReport(idx, undefined).includes('BASH0003')).toBe(true)
  expect(toolsReport(idx, undefined).includes('Read')).toBe(true)
})
