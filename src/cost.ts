// What a prune costs in prompt-cache terms, in input-token equivalents (1 =
// one uncached input token), so it holds for any model's prices. Pure.
//
// The API caches the conversation prefix. A prune changes the conversation
// from its first touched message on, so the next request writes that tail
// again:
//   warm cache: without the prune the tail would be read at 0.1×; with it the
//     smaller tail is written at the write rate (1.25× for 5 min, 2× for 1 h).
//     Each later request then reads `saved` fewer tokens: payback.
//   cold cache: the next request writes everything anyway; the prune only
//     makes that write smaller.
import type { ContextIndex, CtxItem } from '../types'
import { fmt } from './report'

export const CACHE_READ = 0.1
export const cacheWrite = (ttl: string): number => (ttl === '1h' ? 2 : 1.25)

export type PruneCost = {
  /** Estimated tokens leaving the context. */
  saved: number
  /** Tokens from the first changed message to the end, before the prune. */
  tail: number
  isWarm: boolean
  /** Extra spent on the next request (≥ 0); 0 when the cache is cold. */
  extraNow: number
  /** Spared on the next request when the cache is cold. */
  savedNow: number
  /** Requests until a warm prune has paid for itself; undefined when cold or nothing saved. */
  paybackRequests?: number
}

/** Tokens from API message `from` to the end. */
export const tailFrom = (index: Pick<ContextIndex, 'msgTokens'>, from: number): number =>
  index.msgTokens.slice(Math.max(0, from)).reduce((s, n) => s + n, 0)

export function pruneCost(
  index: Pick<ContextIndex, 'msgTokens'>,
  items: readonly Pick<CtxItem, 'msg' | 'tokens'>[],
  cache: { isWarm: boolean; ttl: string } | undefined,
): PruneCost {
  const saved = items.reduce((s, i) => s + i.tokens, 0)
  const first = items.length ? Math.min(...items.map(i => i.msg)) : index.msgTokens.length
  const tail = tailFrom(index, first)
  const isWarm = cache?.isWarm ?? false
  const write = cacheWrite(cache?.ttl ?? '5m')
  if (!isWarm || saved === 0) {
    return { saved, tail, isWarm, extraNow: 0, savedNow: Math.round(saved * write) }
  }
  const extraNow = Math.max(0, Math.round(Math.max(0, tail - saved) * write - tail * CACHE_READ))
  const perRequest = saved * CACHE_READ
  return { saved, tail, isWarm, extraNow, savedNow: 0, paybackRequests: Math.max(1, Math.ceil(extraNow / perRequest)) }
}

/** One line for the pane footer and the confirm dialog. */
export function costLine(c: PruneCost): string {
  if (c.saved === 0) return ''
  if (!c.isWarm) return `cache cold: no re-cache cost, next request ≈${fmt(c.savedNow)} cheaper`
  return `cache warm: re-caches ≈${fmt(c.tail - c.saved)} tok now (≈${fmt(c.extraNow)} extra), pays back in ≈${c.paybackRequests} request(s)`
}

/** What putting `items` back costs: the tail is re-cached, now larger by what returns. */
export function restoreCost(
  index: Pick<ContextIndex, 'msgTokens'>,
  items: readonly { msg: number; tokens: number }[],
  cache: { isWarm: boolean; ttl: string } | undefined,
): { added: number; tail: number; isWarm: boolean; extraNow: number; line: string } {
  const added = items.reduce((s, i) => s + i.tokens, 0)
  const first = items.length ? Math.min(...items.map(i => i.msg)) : index.msgTokens.length
  const tail = tailFrom(index, first)
  const isWarm = cache?.isWarm ?? false
  const write = cacheWrite(cache?.ttl ?? '5m')
  const extraNow = isWarm ? Math.round((tail + added) * write - tail * CACHE_READ) : Math.round(added * write)
  const line = isWarm
    ? `cache warm: re-caches ≈${fmt(tail + added)} tok now (≈${fmt(extraNow)} extra), then ≈${fmt(added)} more per request`
    : `cache cold: adds ≈${fmt(added)} tok to the next request`
  return { added, tail, isWarm, extraNow, line }
}
