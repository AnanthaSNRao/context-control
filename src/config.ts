// The plugin's settings (plugin.json `userConfig`), read with defaults. Pure.

export type Config = {
  /** Context fill (% of the window) a prune must reach for /compact to skip its summary. */
  targetPercent: number
  /** Rows at the end of the conversation never rebuilt. */
  keepRecent: number
  /** Ask before a prune while the prompt cache is warm. */
  confirmWhenWarm: boolean
  /** Apply marks when /compact or auto-compact runs, and ask the summary to keep pins. */
  pruneOnCompact: boolean
  /** Flag likely-safe items to prune (superseded, large and old, old images and thinking). */
  autoSuggest: boolean
  /** A tool result this big (tokens) and old is suggested. */
  largeResultTokens: number
}

export const DEFAULTS: Config = {
  targetPercent: 60,
  keepRecent: 4,
  confirmWhenWarm: true,
  pruneOnCompact: true,
  autoSuggest: true,
  largeResultTokens: 2000,
}

const num = (v: unknown, lo: number, hi: number, d: number): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d
}
const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : d)

export function readConfig(options: unknown): Config {
  const o = (options ?? {}) as Record<string, unknown>
  return {
    targetPercent: num(o.targetPercent, 10, 95, DEFAULTS.targetPercent),
    keepRecent: Math.round(num(o.keepRecent, 2, 50, DEFAULTS.keepRecent)),
    confirmWhenWarm: bool(o.confirmWhenWarm, DEFAULTS.confirmWhenWarm),
    pruneOnCompact: bool(o.pruneOnCompact, DEFAULTS.pruneOnCompact),
    autoSuggest: bool(o.autoSuggest, DEFAULTS.autoSuggest),
    largeResultTokens: Math.round(num(o.largeResultTokens, 200, 200_000, DEFAULTS.largeResultTokens)),
  }
}
