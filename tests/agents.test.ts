import { expect, test } from 'claude-code/testing'

import { agentTitle, agentUsage, agentsReport, findAgent, isLive, nextContext, orderAgents, type AgentLite } from '../src/agents'

const agent = (id: string, taskStatus: string, startTime: number, extra: Partial<AgentLite> = {}): AgentLite => ({
  id,
  description: `task ${id}`,
  type: 'Explore',
  status: taskStatus,
  taskStatus,
  tokenCount: 50_000,
  contextWindowSize: 200_000,
  startTime,
  ...extra,
})

const list = [agent('a1', 'completed', 100), agent('a2', 'running', 50), agent('a3', 'running', 200)]

test('running agents first, newest first within each group', () => {
  expect(orderAgents(list).map(a => a.id)).toEqual(['a3', 'a2', 'a1'])
  expect(isLive({ taskStatus: 'paused' })).toBe(true)
  expect(isLive({ taskStatus: 'killed' })).toBe(false)
})

test('the pane cycles main → each agent → main', () => {
  expect(nextContext(list, null)).toBe('a3')
  expect(nextContext(list, 'a3')).toBe('a2')
  expect(nextContext(list, 'a1')).toBe(null)
  expect(nextContext([], null)).toBe(null)
  expect(nextContext(list, 'gone')).toBe(null) // an agent no longer listed: back to main
})

test('an agent’s fill comes from its own token count and window', () => {
  expect(agentUsage(agent('x', 'running', 0))).toEqual({ tokens: 50_000, window: 200_000, percent: 25 })
  expect(agentUsage(agent('x', 'running', 0, { tokenCount: 0 })).percent).toBe(undefined)
  expect(agentTitle(agent('x', 'running', 0))).toBe('task x (Explore, running)')
})

test('/ctx agents numbers agents for /ctx agent <n>, and marks the one shown', () => {
  const text = agentsReport(list, 'a2')
  const lines = text.split('\n')
  expect(lines[1]?.includes(' 1. running')).toBe(true)
  expect(lines[2]?.startsWith('▸')).toBe(true) // a2, selected
  expect(lines[3]?.includes('completed')).toBe(true)
  expect(agentsReport([], null)).toBe('context-control: no subagents in this session.')
  expect(findAgent(list, '1')?.id).toBe('a3')
  expect(findAgent(list, 'a1')?.id).toBe('a1')
  expect(findAgent(list, '9')).toBe(undefined)
})
