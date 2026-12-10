import { expect, test } from 'claude-code/testing'

import { DEFAULTS, readConfig } from '../src/config'
import { costLine, pruneCost, tailFrom } from '../src/cost'
import { decideCompaction, summaryInstructions } from '../src/policy'

// Ten messages of 1,000 tokens each.
const index = { msgTokens: Array.from({ length: 10 }, () => 1000) }

test('the tail runs from the first changed message to the end', () => {
  expect(tailFrom(index, 7)).toBe(3000)
  expect(tailFrom(index, 0)).toBe(10_000)
})

test('cold cache: no extra cost, the next write is smaller', () => {
  const c = pruneCost(index, [{ msg: 2, tokens: 800 }], { isWarm: false, ttl: '5m' })
  expect(c.extraNow).toBe(0)
  expect(c.savedNow).toBe(1000) // 800 × 1.25
  expect(c.paybackRequests).toBe(undefined)
  expect(costLine(c).startsWith('cache cold')).toBe(true)
})

test('warm cache: re-caching the tail costs extra now, paid back by cheaper reads', () => {
  // tail from msg 2 = 8000; rewrite (8000-800)×1.25 = 9000, minus reading 8000×0.1 = 800 → 8200 extra
  const c = pruneCost(index, [{ msg: 2, tokens: 800 }], { isWarm: true, ttl: '5m' })
  expect(c.tail).toBe(8000)
  expect(c.extraNow).toBe(8200)
  expect(c.paybackRequests).toBe(Math.ceil(8200 / 80))
  expect(costLine(c).includes('pays back')).toBe(true)
})

test('a late change is cheap; a 1h cache writes at 2×', () => {
  const late = pruneCost(index, [{ msg: 9, tokens: 800 }], { isWarm: true, ttl: '5m' })
  const early = pruneCost(index, [{ msg: 0, tokens: 800 }], { isWarm: true, ttl: '5m' })
  expect(late.extraNow < early.extraNow).toBe(true)
  const hour = pruneCost(index, [{ msg: 0, tokens: 800 }], { isWarm: true, ttl: '1h' })
  expect(hour.extraNow > early.extraNow).toBe(true)
})

test('compaction: prune alone when it gets under the target, else summarize', () => {
  expect(decideCompaction({ prunedTokens: 50_000, tokens: 160_000, window: 200_000, targetPercent: 60 })).toBe('prune-only')
  expect(decideCompaction({ prunedTokens: 10_000, tokens: 160_000, window: 200_000, targetPercent: 60 })).toBe('summarize')
  expect(decideCompaction({ prunedTokens: 0, tokens: 10, window: 200_000, targetPercent: 60 })).toBe('summarize')
  expect(decideCompaction({ prunedTokens: 50_000, tokens: undefined, window: 200_000, targetPercent: 60 })).toBe('summarize')
})

test('summary instructions keep the person’s words and add the pins, within a budget', () => {
  expect(summaryInstructions('focus on the API', [])).toBe('focus on the API')
  expect(summaryInstructions(undefined, [])).toBe(undefined)
  const out = summaryInstructions('focus on the API', [
    { short: 'AAAA1111', label: 'Read /spec.md', text: 'the spec' },
    { short: 'BBBB2222', label: 'Read /huge.ts', text: 'y'.repeat(10_000) },
  ])
  expect(out?.startsWith('focus on the API\n\n')).toBe(true)
  expect(out?.includes('AAAA1111 Read /spec.md:\nthe spec')).toBe(true)
  expect(out?.includes('…(cut)')).toBe(true)
  expect((out?.length ?? 0) < 17_000).toBe(true)
})

test('settings fall back to defaults and are clamped', () => {
  expect(readConfig(undefined)).toEqual(DEFAULTS)
  expect(readConfig({ targetPercent: 500, keepRecent: '8', confirmWhenWarm: 'false' })).toEqual({
    ...DEFAULTS,
    targetPercent: 95,
    keepRecent: 8,
    confirmWhenWarm: false,
  })
})
