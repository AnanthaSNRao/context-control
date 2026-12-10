// What to do when /compact or auto-compact runs. Pure.
//
// Prune the marked items first. If that brings the context under the target,
// the prune is the compaction: no summary. Otherwise the summary runs on what
// is left, told to keep the pinned items' content.

export type PinnedContent = { short: string; label: string; text: string }

const PER_ITEM = 4000
const TOTAL = 16000

/** The summary's instructions: the person's own, then the pinned items to keep. */
export function summaryInstructions(user: string | undefined, pinned: readonly PinnedContent[]): string | undefined {
  if (!pinned.length) return user
  let budget = TOTAL
  const parts: string[] = []
  for (const p of pinned) {
    if (budget <= 0) {
      parts.push(`- ${p.short} ${p.label} (content omitted: too long)`)
      continue
    }
    const body = p.text.slice(0, Math.min(PER_ITEM, budget))
    budget -= body.length
    parts.push(`- ${p.short} ${p.label}:\n${body}${p.text.length > body.length ? '\n…(cut)' : ''}`)
  }
  const pins =
    'The user pinned these items as essential. Keep their content in the summary as close to verbatim as possible ' +
    '(code, paths, numbers, decisions):\n' +
    parts.join('\n')
  return user ? `${user}\n\n${pins}` : pins
}

export function decideCompaction(args: {
  prunedTokens: number
  /** Input tokens before the prune, and the window; undefined when unknown. */
  tokens?: number
  window?: number
  targetPercent: number
}): 'prune-only' | 'summarize' {
  const { prunedTokens, tokens, window, targetPercent } = args
  if (prunedTokens <= 0 || tokens === undefined || !window) return 'summarize'
  return tokens - prunedTokens <= (window * targetPercent) / 100 ? 'prune-only' : 'summarize'
}
