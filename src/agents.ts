// Subagent contexts: which agents there are, how full each is, and which one
// the pane shows. Pure: works on plain AgentInfo-shaped data.
import type { UsageSummary } from '../types'
import { fmt } from './report'

/** The parts of `$.agent.list()`'s AgentInfo this plugin uses. */
export type AgentLite = {
  id: string
  description: string
  type: string
  status: string
  taskStatus: string
  tokenCount: number
  contextWindowSize?: number
  startTime: number
}

export const isLive = (a: Pick<AgentLite, 'taskStatus'>): boolean => a.taskStatus === 'running' || a.taskStatus === 'pending' || a.taskStatus === 'paused'

/** Running agents first, then newest first. */
export const orderAgents = (list: readonly AgentLite[]): AgentLite[] =>
  [...list].sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.startTime - a.startTime)

/** The pane's context after `current` (null = main): main, then each agent in order, then main again. */
export function nextContext(list: readonly AgentLite[], current: string | null): string | null {
  const ids = [null, ...orderAgents(list).map(a => a.id)]
  const at = ids.indexOf(current)
  return ids[(at + 1) % ids.length] ?? null
}

export function agentUsage(a: AgentLite): UsageSummary {
  const window = a.contextWindowSize ?? 0
  return {
    tokens: a.tokenCount || undefined,
    window,
    percent: window && a.tokenCount ? Math.min(100, Math.round((a.tokenCount / window) * 100)) : undefined,
  }
}

export const agentTitle = (a: Pick<AgentLite, 'description' | 'type' | 'taskStatus'>): string =>
  `${a.description || a.type} (${a.type}, ${a.taskStatus})`

/** `/ctx agents`: one line per agent, numbered for `/ctx agent <n>`. */
export function agentsReport(list: readonly AgentLite[], selected: string | null): string {
  if (!list.length) return 'context-control: no subagents in this session.'
  const rows = orderAgents(list).map((a, i) => {
    const u = agentUsage(a)
    const fill = u.percent !== undefined ? `${u.percent}% of ${fmt(u.window)}` : `≈${fmt(a.tokenCount)} tok`
    const mark = a.id === selected ? '▸' : ' '
    return `${mark} ${String(i + 1).padStart(2)}. ${a.taskStatus.padEnd(9)} ${fill.padEnd(14)} ${a.type.padEnd(16).slice(0, 16)} ${a.description}`
  })
  return [
    `context-control · ${list.length} subagent(s):`,
    ...rows,
    '',
    'Inspect one: /ctx agent <n> (the pane follows; /ctx agent main to go back) · in the pane: t cycles contexts',
    "Marks on an agent's items apply at that agent's next compaction (when it fills up); a finished agent's context is gone.",
  ].join('\n')
}

/** An agent by its number in `/ctx agents` (1-based) or its id. */
export function findAgent(list: readonly AgentLite[], ref: string): AgentLite | undefined {
  const n = Number(ref)
  if (Number.isInteger(n) && n >= 1) return orderAgents(list)[n - 1]
  return list.find(a => a.id === ref || a.id.endsWith(ref))
}
