// The one place that reads the session through `$`. Everything it returns is
// plain data for the pure modules (model, report, context).
import type { EngineInterface } from 'claude-code'

import { calibrate } from './estimate'
import type { ContextIndex, UsageSummary } from '../types'
import { buildIndex, scaleIndex } from './model'

export type Snapshot = {
  /** Calibrated to the engine's Messages figure when one is available. */
  index: ContextIndex
  usage?: UsageSummary
  /** Raw estimate ÷ engine figure, 1 when uncalibrated. */
  scale: number
}

export async function readUsage($: EngineInterface): Promise<{ usage: UsageSummary; messagesTokens?: number } | undefined> {
  try {
    const u = await $.session.usage({ breakdown: 'summary' })
    const now = await $.clock.now()
    const used = u.context.breakdown?.categories.filter(c => c.kind === 'used') ?? []
    const cache = u.promptCache
    return {
      usage: {
        tokens: u.context.tokens,
        window: u.context.window,
        percent: u.context.percent,
        categories: used.map(c => ({ id: c.id, name: c.name, tokens: c.tokens })),
        cache: cache && {
          isWarm: cache.isWarm,
          msLeft: cache.expiresAt === undefined ? undefined : cache.expiresAt - now,
          ttl: cache.ttl,
        },
      },
      messagesTokens: used.find(c => c.id === 'messages')?.tokens,
    }
  } catch {
    return undefined
  }
}

/** Instructions prefix that marks a compaction as ours. */
export const MARK = 'context-control:apply '

/**
 * Start our own compaction with `spec` (`ids=a,b` or `thinking`). It can't run
 * inside the dispatch that asks (a command, a press), so it starts right
 * after, between turns. `then` runs once it settled.
 */
export function startPrune($: EngineInterface, spec: string, then?: () => void): void {
  $.clock.after(0, () => {
    $.session
      .compact({ instructions: MARK + spec })
      .then(r => {
        if ('skip' in r && r.skip) $.ui.log(`context-control: prune skipped: ${r.skip}`)
      })
      .catch((err: unknown) => $.ui.log(`context-control: prune failed: ${String(err)}`))
      .finally(() => then?.())
  })
}

/** Index the main conversation, calibrated; `{ deny }` when it can't be read. */
export async function readSnapshot($: EngineInterface): Promise<Snapshot | { deny: string }> {
  const [rows, read] = await Promise.all([$.session.messages({ as: 'api' }), readUsage($)])
  if ('deny' in rows) return { deny: String(rows.deny) }
  const raw = buildIndex(rows)
  const scale = calibrate(raw.totals.all, read?.messagesTokens)
  return { index: scaleIndex(raw, scale), usage: read?.usage, scale }
}
