// Suggestions: items that are likely safe to prune, each with a reason. They
// are only flags: nothing leaves the context until the person accepts one,
// which turns it into an ordinary mark. Pure.
import type { ContextIndex, CtxItem } from '../types'

export type SuggestReason = 'superseded' | 'large' | 'old-image' | 'old-thinking'

export type Suggestion = {
  id: string
  reason: SuggestReason
  /** One line for people: "Read again at t7", "4.1k tok, 5 turns old". */
  detail: string
  tokens: number
}

export type SuggestOptions = {
  /** A tool result this big (tokens) is "large". */
  largeTokens: number
  /** Turns before large results and thinking are "old". */
  olderThanTurns: number
  /** Turns before images are "old". */
  imageTurns: number
}

export const SUGGEST_DEFAULTS: SuggestOptions = { largeTokens: 2000, olderThanTurns: 3, imageTurns: 2 }

/** Tools whose results carry the session's decisions: never suggested. */
export const KEEP_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task', 'AskUserQuestion', 'ExitPlanMode', 'TodoWrite'])

export const REASON_TAG: Record<SuggestReason, string> = {
  superseded: 'superseded',
  large: 'large, old',
  'old-image': 'old image',
  'old-thinking': 'old thinking',
}

const fmtTok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))

/** A later, live result of the same call that covers this one's scope. */
function supersededBy(item: CtxItem, later: readonly CtxItem[]): CtxItem | undefined {
  if (item.kind !== 'tool-result' || !item.key) return undefined
  return later.find(
    l => l.kind === 'tool-result' && l.key === item.key && !l.isPruned && !l.isError && (l.scope === '' || l.scope === item.scope),
  )
}

export function suggest(
  index: Pick<ContextIndex, 'items' | 'turns'>,
  marks: ReadonlySet<string>,
  pins: ReadonlySet<string>,
  opts: SuggestOptions = SUGGEST_DEFAULTS,
): Suggestion[] {
  const out: Suggestion[] = []
  const items = index.items
  items.forEach((item, at) => {
    if (item.isPruned || pins.has(item.id) || marks.has(item.id)) return
    if (item.tool && KEEP_TOOLS.has(item.tool) && item.kind === 'tool-result') return
    const age = index.turns - item.turn
    if (age < 1) return // never the turn under way

    const newer = supersededBy(item, items.slice(at + 1))
    if (newer) {
      out.push({ id: item.id, reason: 'superseded', detail: `${item.tool} ran again at t${newer.turn}`, tokens: item.tokens })
    } else if (item.kind === 'tool-result' && item.tokens >= opts.largeTokens && age >= opts.olderThanTurns) {
      out.push({ id: item.id, reason: 'large', detail: `${fmtTok(item.tokens)} tok, ${age} turns old`, tokens: item.tokens })
    } else if (item.kind === 'image' && age >= opts.imageTurns) {
      out.push({ id: item.id, reason: 'old-image', detail: `${age} turns old`, tokens: item.tokens })
    } else if (item.kind === 'thinking' && age >= opts.olderThanTurns) {
      out.push({ id: item.id, reason: 'old-thinking', detail: `${age} turns old`, tokens: item.tokens })
    }
  })
  return out.sort((a, b) => b.tokens - a.tokens)
}

export const suggestedTokens = (list: readonly Suggestion[]): number => list.reduce((s, x) => s + x.tokens, 0)
