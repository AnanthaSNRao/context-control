// context-control: wiring only. Logic lives in ../src.
//
// /ctx reports what fills the context; /ctx open shows it in a side pane
// where rows are marked for pruning or pinned (kept with the conversation),
// and the status line carries the fill, marks and cache state. Apply (pane
// `a`, or /ctx prune) prunes marked tool results, thinking and images through
// our own compaction, with no model summary: originals are saved first, and
// the model can fetch one back with the ctx_restore tool. While the prompt
// cache is warm a prune asks first (now, when the cache goes cold, or not).
// /compact and auto-compact apply the marks first, and summarize only when
// the context is still over the target, asking the summary to keep pins.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { readConfig, DEFAULTS, type Config } from '../src/config'
import { costLine, pruneCost, restoreCost } from '../src/cost'
import { blockText, buildIndex, indexWithBlocks } from '../src/model'
import {
  findApply,
  findEntry,
  loadOriginal,
  readIndex,
  recordRestored,
  restorable,
  saveOriginals,
  undoTarget,
} from '../src/offload'
import { planPrune, planRestore, resolveIds, type PlanResult } from '../src/plan'
import { allReport, fmt, historyReport, suggestReport, summaryReport, toolsReport } from '../src/report'
import { SUGGEST_DEFAULTS, suggest, suggestedTokens, type Suggestion } from '../src/suggest'
import { decideCompaction, summaryInstructions } from '../src/policy'
import { MARK, listAgents, readAgentSnapshot, readSnapshot, readUsage, startPrune } from '../src/session'
import {
  DEFAULT_VIEW,
  FILTER_LABEL,
  nextFilter,
  paneHeader,
  paneRows,
  statusText,
  summarizeMarks,
} from '../src/ui/rows'
import { agentTitle, agentUsage, agentsReport, findAgent, isLive, nextContext } from '../src/agents'
import type { AgentSnap, CtxItem, PaneView, Snap } from '../types'

const PANE = 'context-control'

/** Settings from plugin.json's userConfig; set by `register` (a reload re-reads them). */
let config: Config = DEFAULTS
/** A prune waiting for the cache to go cold (lost on reload: the marks stay). */
let queued: { cancel: () => void; label: string } | undefined

// Bump a shape tag when that value's meaning changes: old stored values are then ignored.
const marks = atom({ plugin: 'context-control', key: 'marks' } as const, [], { shape: 'marks-1' })
const pins = atom({ plugin: 'context-control', key: 'pins' } as const, [], { shape: 'pins-1' })
const view = atom({ plugin: 'context-control', key: 'view' } as const, DEFAULT_VIEW, { shape: 'view-2' })
const snap = atom({ plugin: 'context-control', key: 'snap' } as const, null, { shape: 'snap-4' })
const queuedLabel = atom({ plugin: 'context-control', key: 'queued' } as const, null, { shape: 'queued-1' })
const agentSel = atom({ plugin: 'context-control', key: 'agentSel' } as const, null, { shape: 'agentSel-1' })
const agentSnap = atom({ plugin: 'context-control', key: 'agentSnap' } as const, null, { shape: 'agentSnap-1' })

const USAGE =
  'context-control: /ctx [all|tools|open|suggest] · /ctx suggest mark · /ctx mark|unmark|pin|unpin <id...> · ' +
  '/ctx prune [id...] (no ids: the marked ones) · /ctx prune-thinking · /ctx show <id> · ' +
  '/ctx history · /ctx undo · /ctx restore <n|id...>'

/** The registered tool's name as the model calls it. */
const RESTORE_TOOL = 'mcp__context-control__ctx_restore'

const kindCount = (items: readonly { kind: string }[]): string => {
  const n = (k: string) => items.filter(i => i.kind === k).length
  return [
    n('tool-result') && `${n('tool-result')} result(s)`,
    n('thinking') && `${n('thinking')} thinking`,
    n('image') && `${n('image')} image(s)`,
  ]
    .filter(Boolean)
    .join(', ')
}

/** One line on what a prune did, for the transcript. */
function outcomeLine(plan: PlanResult): string {
  const parts = [`context-control: pruned ${kindCount(plan.pruned)}`]
  if (plan.collateral.length) {
    parts.push(`also dropped ${plan.collateral.map(i => i.short).join(', ')} (same message, unmarked)`)
  }
  parts.push(`saved ≈${fmt(plan.tokensSaved)} tok`, 'originals kept', 'no summary')
  return parts.join(' · ')
}

/** Why items were skipped, grouped by reason. */
function skippedLine(plan: PlanResult): string | undefined {
  if (!plan.skipped.length) return undefined
  const byReason = new Map<string, string[]>()
  for (const s of plan.skipped) byReason.set(s.reason, [...(byReason.get(s.reason) ?? []), s.item.short])
  return `context-control: skipped ${[...byReason].map(([why, ids]) => `${ids.join(', ')} (${why})`).join('; ')}`
}

/** Suggestions for the current settings; none when autoSuggest is off, unless `force`. */
function suggestionsFor(
  index: Snap['index'],
  marks: readonly string[],
  pins: readonly string[],
  force = false,
): Suggestion[] {
  if (!config.autoSuggest && !force) return []
  return suggest(index, new Set(marks), new Set(pins), { ...SUGGEST_DEFAULTS, largeTokens: config.largeResultTokens })
}

const toggle = (list: readonly string[], id: string): string[] =>
  list.includes(id) ? list.filter(x => x !== id) : [...list, id]

/** Re-read the context into `snap` and refresh the status line. */
async function refresh($: EngineInterface): Promise<void> {
  const s = await readSnapshot($)
  if ('deny' in s) return
  // State holds plain JSON: drop undefined fields.
  const next: Snap = JSON.parse(JSON.stringify({ index: s.index, usage: s.usage, at: await $.clock.now() }))
  await update($, snap, () => next)
  await showStatus($)
}

/** Re-read the selected subagent's context (or clear it when the main one is selected). */
async function refreshAgent($: EngineInterface): Promise<void> {
  const sel = await read($, agentSel)
  if (!sel) return void (await update($, agentSnap, () => null))
  const s = await readAgentSnapshot($, sel)
  if ('deny' in s) return void (await update($, agentSnap, () => null))
  const next: AgentSnap = JSON.parse(
    JSON.stringify({
      index: s.index,
      usage: s.usage,
      at: await $.clock.now(),
      agentId: sel,
      title: agentTitle(s.agent),
      isLive: isLive(s.agent),
    }),
  )
  await update($, agentSnap, () => next)
}

/** Point the pane (and /ctx agent) at a subagent's context, or back at the main one. */
async function selectContext($: EngineInterface, agentId: string | null): Promise<void> {
  await update($, agentSel, () => agentId)
  await refreshAgent($)
}

async function showStatus($: EngineInterface): Promise<void> {
  const [s, m, p] = await Promise.all([read($, snap), read($, marks), read($, pins)])
  const suggested = s ? suggestedTokens(suggestionsFor(s.index, m, p)) : 0
  $.ui.status(statusText(s, new Set(m), new Set(p), queued ? `prune queued: ${queued.label}` : undefined, suggested))
}

async function setMarks($: EngineInterface, change: (list: string[]) => string[]): Promise<void> {
  await update($, marks, change, { lasts: 'transcript' })
  await showStatus($)
}

async function setPins($: EngineInterface, change: (list: string[]) => string[]): Promise<void> {
  await update($, pins, change, { lasts: 'transcript' })
  await showStatus($)
}

/** Toggle a pin; a pinned item is never marked. */
async function togglePin($: EngineInterface, id: string): Promise<void> {
  await setPins($, list => toggle(list, id))
  if ((await read($, pins)).includes(id)) await setMarks($, list => list.filter(x => x !== id))
}

/**
 * Prune `items` with compaction spec `spec` (`marks`, `thinking`, `ids=…`).
 * While the cache is warm (and the setting says so) ask first: now, when the
 * cache goes cold, or not at all. Answers a line for the person.
 */
async function requestPrune($: EngineInterface, items: readonly CtxItem[], spec: string, label: string): Promise<string> {
  if (!items.length) return 'context-control: nothing to prune.'
  const s = await readSnapshot($)
  if ('deny' in s) return `context-control: can't read this session (${s.deny}).`
  const cost = pruneCost(s.index, items, s.usage?.cache)
  const what = `${label} (≈${fmt(cost.saved)} tok)`

  if (cost.isWarm && config.confirmWhenWarm) {
    const left = s.usage?.cache?.msLeft
    const coldIn = left !== undefined ? ` It goes cold in about ${Math.max(1, Math.round(left / 60_000))} min.` : ''
    const answer = await $.ui
      .ask(`Prune ${what}? The prompt cache is warm: ${costLine(cost)}.${coldIn}`, [
        'Prune now',
        'Prune when the cache goes cold',
        'Cancel',
      ])
      .catch(() => 'Cancel')
    if (answer === 'Prune when the cache goes cold') {
      queuePrune($, spec, what, left ?? 0)
      return `context-control: ${what} will be pruned once the cache goes cold.`
    }
    if (answer !== 'Prune now') return 'context-control: prune cancelled.'
  }

  cancelQueued($)
  startPrune($, spec, () => void refresh($))
  return `context-control: pruning ${what}…${cost.isWarm ? '' : ' (cache cold: no re-cache cost)'}`
}

function cancelQueued($: EngineInterface): void {
  queued?.cancel()
  queued = undefined
  void update($, queuedLabel, () => null).then(() => showStatus($))
}

/** Run `spec` once the cache has gone cold; re-checks when the timer fires, since a new turn warms it again. */
function queuePrune($: EngineInterface, spec: string, label: string, msLeft: number): void {
  queued?.cancel()
  const timer = $.clock.after(Math.max(0, msLeft) + 5_000, () => {
    void (async () => {
      const u = await readUsage($)
      const left = u?.usage.cache?.msLeft ?? 0
      if (u?.usage.cache?.isWarm && left > 0) return queuePrune($, spec, label, left)
      queued = undefined
      await update($, queuedLabel, () => null)
      try {
        await $.session.compact({ instructions: MARK + spec })
        await refresh($)
      } catch {
        // A turn is running: try again shortly.
        queuePrune($, spec, label, 60_000)
      }
    })()
  })
  queued = { cancel: () => timer.cancel(), label }
  void update($, queuedLabel, () => label).then(() => showStatus($))
}

/**
 * Put pruned tool results back in place. Restoring changes the conversation
 * too, so a warm cache asks first. Answers a line for the person.
 */
async function requestRestore($: EngineInterface, ids: readonly string[], label: string): Promise<string> {
  if (!ids.length) return 'context-control: nothing to restore.'
  const [s, offload] = await Promise.all([readSnapshot($), readIndex($)])
  if ('deny' in s) return `context-control: can't read this session (${s.deny}).`
  const wanted = new Set(ids)
  const stubs = s.index.items.filter(i => wanted.has(i.id) && i.isPruned)
  if (!stubs.length) return 'context-control: none of those are pruned in the conversation now.'
  const cost = restoreCost(
    s.index,
    stubs.map(i => ({ msg: i.msg, tokens: offload.items[i.id]?.tokens ?? 0 })),
    s.usage?.cache,
  )
  const what = `${label} (≈${fmt(cost.added)} tok back)`
  if (cost.isWarm && config.confirmWhenWarm) {
    const answer = await $.ui.ask(`Restore ${what}? ${cost.line}.`, ['Restore now', 'Cancel']).catch(() => 'Cancel')
    if (answer !== 'Restore now') return 'context-control: restore cancelled.'
  }
  startPrune($, `restore=${stubs.map(i => i.id).join(',')}`, () => void refresh($))
  return `context-control: restoring ${what}…`
}

/** Prune the marked items. */
async function applyMarks($: EngineInterface): Promise<string> {
  const [s, m, p] = await Promise.all([read($, snap), read($, marks), read($, pins)])
  if (!s) return 'context-control: context not read yet, try again in a moment.'
  const sum = summarizeMarks(s.index.items, new Set(m), new Set(p))
  if (!sum.applicable.length) return 'context-control: nothing marked to prune.'
  return requestPrune($, sum.applicable, 'marks', `${sum.applicable.length} marked item(s)`)
}

export const register: Register = (on, options) => {
  config = readConfig(options)

  on('session.start', async ($, e, next) => {
    // A reload drops the queued prune's timer: don't show one that won't run.
    if (!queued) await update($, queuedLabel, () => null)
    // While the pane shows a running subagent, keep its context current.
    $.clock.every(5_000, () => {
      void read($, agentSnap).then(a => (a?.isLive ? refreshAgent($) : undefined))
    })
    await $.command.register({
      name: 'ctx',
      description: 'context-control: see, mark, pin and prune what fills your context (/ctx open for the pane)',
    })
    await $.tool.register({
      name: 'ctx_restore',
      title: 'Restore pruned context',
      description:
        'Returns the original content of something context-control pruned from this conversation: a tool result, ' +
        'an image, or a thinking block. Call it with the id from a "[pruned by context-control: … id X …]" stub ' +
        'when you need what was there, instead of re-running the tool.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'The id shown in the stub, e.g. ab12cd34 or img-1a2b3c' } },
        required: ['id'],
      },
      isDeferred: false,
      isReadOnly: true,
    })
    const started = await next(e)
    void refresh($)
    return started
  })

  // After each main-thread turn: re-read, so the pane and status line stay current.
  on('session.measure', async ($, e, next) => {
    const measured = await next(e)
    void refresh($)
    return measured
  })

  // A subagent finished a turn: re-read it if the pane shows it.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    const id = (e as { agentId?: string }).agentId
    if (id !== undefined && id === (await read($, agentSel))) void refreshAgent($)
    return done
  })

  on('command.run', { command: 'ctx' }, async ($, e) => {
    const [verb = '', ...args] = e.args.trim().split(/\s+/).filter(Boolean)
    const known = ['', 'list', 'all', 'tools', 'open', 'pane', 'mark', 'unmark', 'pin', 'unpin', 'prune', 'prune-thinking', 'thinking', 'show', 'suggest', 'history', 'undo', 'restore', 'agents', 'agent']
    if (!known.includes(verb)) return { text: USAGE }

    if (verb === 'agents') return { text: agentsReport(await listAgents($), await read($, agentSel)) }

    if (verb === 'agent') {
      if (!args[0] || args[0] === 'main') {
        await selectContext($, null)
        return { text: 'context-control: showing the main conversation.' }
      }
      const agent = findAgent(await listAgents($), args[0])
      if (!agent) return { text: `context-control: no subagent ${args[0]}. See /ctx agents.` }
      await selectContext($, agent.id)
      const a = await read($, agentSnap)
      if (!a) return { text: `context-control: can't read ${agentTitle(agent)}'s context.` }
      const [mk, pn] = [await read($, marks), await read($, pins)]
      const body = summaryReport(a.index, a.usage, 15, suggestionsFor(a.index, mk, pn)).replace(/^context-control · /, '')
      const note = a.isLive
        ? "Marks here apply at this agent's next compaction (when it fills up)."
        : "This agent has finished: its context is no longer used, so there's nothing to prune."
      return { text: `context-control · agent: ${a.title} · ${body}\n${note}` }
    }

    if (verb === 'history') {
      const offload = await readIndex($).catch(() => undefined)
      if (!offload) return { text: "context-control: can't read the prune history." }
      return { text: historyReport(offload.applies, offload.items, await $.clock.now()) }
    }

    if (verb === 'undo' || verb === 'restore') {
      const offload = await readIndex($).catch(() => undefined)
      if (!offload) return { text: "context-control: can't read the prune history." }
      if (verb === 'undo' || !args.length) {
        const last = undoTarget(offload)
        if (!last) return { text: 'context-control: nothing to undo (images and thinking stay viewable with /ctx show <id>).' }
        return { text: await requestRestore($, restorable(offload, last), 'the last prune') }
      }
      const apply = args.length === 1 ? findApply(offload, args[0] ?? '') : undefined
      if (apply) {
        const ids = restorable(offload, apply)
        if (!ids.length) return { text: `context-control: prune ${args[0]} has no tool results left to put back.` }
        return { text: await requestRestore($, ids, `prune ${args[0]}`) }
      }
      const entries = args.map(a => ({ a, e: findEntry(offload, a) }))
      const missing = entries.filter(x => !x.e).map(x => x.a)
      if (missing.length) return { text: `context-control: no pruned item or prune number ${missing.join(', ')}. See /ctx history.` }
      const notInPlace = entries.filter(x => x.e?.kind !== 'tool-result').map(x => x.a)
      if (notInPlace.length) {
        return {
          text:
            `context-control: ${notInPlace.join(', ')}: images and thinking can't go back in place. ` +
            'View them with /ctx show <id>; Claude can use ctx_restore.',
        }
      }
      return { text: await requestRestore($, entries.map(x => x.e?.id ?? ''), `${entries.length} item(s)`) }
    }

    if (verb === 'show') {
      if (!args[0]) return { text: 'context-control: usage: /ctx show <id>' }
      const original = await loadOriginal($, args[0]).catch(() => undefined)
      if (!original) return { text: `context-control: no saved original for ${args[0]}.` }
      const head = `context-control: original of ${original.short} (${original.kind}${original.tool ? ` ${original.tool}` : ''} ${original.label}, ≈${fmt(original.tokens)} tok)`
      const body = original.image ? `[image, ${original.image.mediaType}; the model can view it with ctx_restore]` : original.text ?? ''
      return { text: `${head}\n${body.length > 8000 ? `${body.slice(0, 8000)}\n… (${body.length - 8000} more chars)` : body}` }
    }

    if (verb === 'open' || verb === 'pane') {
      void refresh($)
      const opened = await $.ui.open({ id: PANE, title: 'Context' })
      return { text: opened.isPlaced ? 'context-control: pane opened.' : 'context-control: no pane here; use /ctx and /ctx all.' }
    }

    const s = await readSnapshot($)
    if ('deny' in s) return { text: `context-control: can't read this session (${s.deny}).` }
    const { index, usage } = s

    const pinned = await read($, pins)
    const marked = await read($, marks)

    if (verb === '' || verb === 'list') {
      return { text: summaryReport(index, usage, 15, suggestionsFor(index, marked, pinned)) }
    }
    if (verb === 'suggest') {
      const list = suggestionsFor(index, marked, pinned, true)
      if (args[0] !== 'mark') return { text: suggestReport(index, list, usage) }
      if (!list.length) return { text: 'context-control: nothing to suggest right now.' }
      await setMarks($, l => [...new Set([...l, ...list.map(x => x.id)])])
      return {
        text: `context-control: marked ${list.length} suggested item(s), ≈${fmt(suggestedTokens(list))} tok. Prune them with /ctx prune.`,
      }
    }
    if (verb === 'all') return { text: allReport(index, usage) }
    if (verb === 'tools') return { text: toolsReport(index, usage) }

    if (verb === 'prune-thinking' || verb === 'thinking') {
      // Pinned thinking is kept: the plan refuses any rebuild that would drop it.
      const thinking = index.items.filter(i => i.kind === 'thinking' && !pinned.includes(i.id))
      return { text: await requestPrune($, thinking, 'thinking', `${thinking.length} thinking block(s)`) }
    }

    if (verb === 'prune' && args[0] === 'cancel') {
      if (!queued) return { text: 'context-control: no prune is queued.' }
      cancelQueued($)
      return { text: 'context-control: queued prune cancelled.' }
    }

    if (verb === 'prune' && args.length === 0) return { text: await applyMarks($) }

    if (args[0] === 'all' && verb === 'unmark') {
      await setMarks($, () => [])
      return { text: 'context-control: all marks cleared.' }
    }

    const shown = await read($, agentSnap)
    const mainIds = new Set(index.items.map(i => i.id))
    const { hits, unknown } = resolveIds(args, [...index.items, ...(shown?.index.items ?? [])])
    if (unknown.length) return { text: `context-control: unknown id(s): ${unknown.join(', ')}. Run /ctx to list ids.` }
    if (!hits.length) return { text: USAGE }
    const ids = hits.map(h => h.id)
    const names = hits.map(h => h.short).join(', ')

    switch (verb) {
      case 'mark': {
        const free = ids.filter(id => !pinned.includes(id))
        await setMarks($, list => [...new Set([...list, ...free])])
        const skipped = ids.length - free.length
        return { text: `context-control: marked ${free.length}${skipped ? ` (${skipped} pinned, skipped)` : ''}.` }
      }
      case 'unmark':
        await setMarks($, list => list.filter(id => !ids.includes(id)))
        return { text: `context-control: unmarked ${names}.` }
      case 'pin':
        await setPins($, list => [...new Set([...list, ...ids])])
        await setMarks($, list => list.filter(id => !ids.includes(id)))
        return { text: `context-control: pinned ${names}; they won't be pruned.` }
      case 'unpin':
        await setPins($, list => list.filter(id => !ids.includes(id)))
        return { text: `context-control: unpinned ${names}.` }
      default: {
        // prune <ids>
        const blocked = hits.filter(h => pinned.includes(h.id))
        if (blocked.length) return { text: `context-control: ${blocked.map(h => h.short).join(', ')} pinned; unpin to prune.` }
        // A subagent's items can't be pruned on demand: mark them for its next compaction.
        const inAgent = hits.filter(h => !mainIds.has(h.id))
        if (inAgent.length) {
          await setMarks($, list => [...new Set([...list, ...inAgent.map(h => h.id)])])
          if (inAgent.length === hits.length) {
            return { text: `context-control: marked ${inAgent.length} subagent item(s); they go at that agent's next compaction.` }
          }
        }
        const inMain = hits.filter(h => mainIds.has(h.id))
        return { text: await requestPrune($, inMain, `ids=${inMain.map(h => h.id).join(',')}`, `${inMain.length} item(s)`) }
      }
    }
  })

  on('tool.run', { tool: RESTORE_TOOL }, async ($, e) => {
    const id = String((e as unknown as Record<string, unknown>).id ?? '').trim()
    if (!id) return { deny: 'ctx_restore needs the id from a pruned stub.' }
    const original = await loadOriginal($, id).catch(() => undefined)
    if (!original) return { deny: `Nothing pruned by context-control has the id ${id}.` }
    const head = `Original of ${original.short}, pruned by context-control (${original.kind}${original.tool ? ` from ${original.tool}` : ''}: ${original.label}).`
    if (original.image) {
      return {
        result: { id: original.id, kind: 'image' },
        content: [
          { type: 'text', text: head },
          { type: 'image', source: { type: 'base64', media_type: original.image.mediaType, data: original.image.data } },
        ],
      }
    }
    const note = original.kind === 'thinking' ? 'This was your own earlier reasoning:\n\n' : ''
    return {
      result: { id: original.id, kind: original.kind },
      content: [{ type: 'text', text: `${head}\n\n${note}${original.text ?? ''}` }],
    }
  }).catch(() => ({ deny: 'ctx_restore failed to read the saved original.' }))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const [main, m, p, v, q, sel, a] = await Promise.all([
      read($, snap),
      read($, marks),
      read($, pins),
      read($, view),
      read($, queuedLabel),
      read($, agentSel),
      read($, agentSnap),
    ])
    // The context shown: the main conversation, or the selected subagent's.
    const agent = sel && a?.agentId === sel ? a : null
    const s = sel ? agent : main
    const markSet = new Set(m)
    const pinSet = new Set(p)
    const items = s?.index.items ?? []
    const sum = summarizeMarks(items, markSet, pinSet)
    const suggestions = s ? suggestionsFor(s.index, m, p) : []
    const suggestedMap = new Map(suggestions.map(x => [x.id, x.reason]))
    const rows = paneRows(items, v, markSet, pinSet, e.props.bodyColumns, suggestedMap)
    const cost = !sel && s && sum.applicable.length ? costLine(pruneCost(s.index, sum.applicable, s.usage?.cache)) : ''
    const onScreen = e.props.view.agentId
    const header = sel ? (agent ? `agent: ${agent.title} · ${paneHeader(agent)}` : 'reading the agent’s context…') : paneHeader(main)
    const apply = () =>
      sel
        ? $.ui.toast(
            agent?.isLive
              ? "Marks on this agent apply at its next compaction (when it fills up)."
              : "This agent has finished: its context is no longer used.",
          )
        : applyMarks($).then(line => $.ui.toast(line))
    const cycle = async () => {
      await selectContext($, nextContext(await listAgents($), sel))
      if (!(await read($, agentSel))) await refresh($)
    }
    const setView = (change: (old: PaneView) => PaneView) => update($, view, change)

    const press = (id: string) => (v.mode === 'pin' ? togglePin($, id) : setMarks($, list => toggle(list, id)))

    return (
      <Box flexDirection="column">
        <Text bold wrap="truncate">{header}</Text>
        {onScreen && onScreen !== sel ? (
          <Text dimColor wrap="truncate">The transcript shows a subagent: press t to inspect its context.</Text>
        ) : null}
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Button key="filter" plain hotkey="f" onPress={() => setView(o => ({ ...o, filter: nextFilter(o.filter) }))}>
            {FILTER_LABEL[v.filter]}
          </Button>
          <Button key="sort" plain hotkey="s" onPress={() => setView(o => ({ ...o, sort: o.sort === 'size' ? 'order' : 'size' }))}>
            {v.sort === 'size' ? 'by size' : 'in order'}
          </Button>
          <Button key="mode" plain hotkey="m" onPress={() => setView(o => ({ ...o, mode: o.mode === 'mark' ? 'pin' : 'mark' }))}>
            {v.mode === 'mark' ? 'press marks' : 'press pins'}
          </Button>
          <Button key="refresh" plain hotkey="r" onPress={() => (sel ? refreshAgent($) : refresh($))}>
            refresh
          </Button>
          <Button key="context" plain hotkey="t" onPress={cycle}>
            {sel ? 'context: agent' : 'context: main'}
          </Button>
        </Box>
        <Box flexDirection="column" overflowY="scroll" flexGrow={1}>
          {rows.length === 0 && <Text dimColor>{s ? 'Nothing here for this filter.' : 'Reading context…'}</Text>}
          {rows.map(r => (
            <Button key={r.id} plain onPress={() => press(r.id)}>
              {r.isPruned || r.isPinned ? <Text dimColor>{r.text}</Text> : r.isMarked ? <Text color="warning">{r.text}</Text> : r.text}
            </Button>
          ))}
        </Box>
        <Text dimColor wrap="truncate">
          {sum.count
            ? `${sum.count} marked ≈${fmt(sum.tokens)} tok · ${pinSet.size} pinned`
            : `nothing marked · ${pinSet.size} pinned`}
        </Text>
        {cost ? <Text dimColor wrap="truncate">{cost}</Text> : null}
        {q ? <Text color="warning" wrap="truncate">{`prune queued: ${q}, when the cache goes cold (/ctx prune cancel)`}</Text> : null}
        <Box flexDirection="row" columnGap={1}>
          <Button key="apply" hotkey="a" variant="primary" onPress={apply}>
            {sel ? 'apply (at its compaction)' : 'apply'}
          </Button>
          <Button key="clear" hotkey="c" onPress={() => setMarks($, () => [])}>
            clear marks
          </Button>
          {suggestions.length ? (
            <Button
              key="accept"
              hotkey="g"
              onPress={() => setMarks($, l => [...new Set([...l, ...suggestions.map(x => x.id)])])}
            >
              {`mark ${suggestions.length} suggested (≈${fmt(suggestedTokens(suggestions))})`}
            </Button>
          ) : null}
        </Box>
      </Box>
    )
  })

  on('session.compact', async ($, e, next) => {
    const instructions = e.instructions ?? ''
    // Summaries computed ahead: pass through.
    if (e.trigger === 'precompute') return next(e)
    const agentId = e.agentId

    // /compact, auto-compact, or a subagent's own compaction: marks first, then
    // the summary only if still needed. (Only the main thread takes our own
    // MARK compactions: `$.session.compact` can't reach a subagent.)
    if (!instructions.startsWith(MARK) || agentId !== undefined) {
      if (!config.pruneOnCompact) return next(e)
      const api = await $.session.messages(agentId !== undefined ? { agentId, as: 'api' } : { as: 'api' })
      if ('deny' in api) return next(e)
      const agent = agentId !== undefined ? (await listAgents($)).find(a => a.id === agentId) : undefined
      const who = agent ? `context-control [${agent.description || agent.type}]` : 'context-control'
      const [markIds, pinIds] = [new Set(await read($, marks)), new Set(await read($, pins))]

      let messages = e.messages
      let plan: PlanResult | undefined
      if (markIds.size) {
        const p = planPrune({ rows: e.messages, api, targets: markIds, pinned: pinIds, keepRecent: config.keepRecent })
        if (p.pruned.length) {
          try {
            await saveOriginals($, p.originals, `a${await $.clock.now()}`)
            plan = p
            messages = p.messages
            const gone = new Set(p.originals.map(o => o.id))
            await setMarks($, list => list.filter(id => !gone.has(id)))
          } catch (err) {
            $.ui.log(`context-control: couldn't save originals (${String(err)}); compacting without pruning marks`)
          }
        }
      }

      const usage = agent ? agentUsage(agent) : (await readUsage($))?.usage
      const decision = decideCompaction({
        prunedTokens: plan?.tokensSaved ?? 0,
        tokens: usage?.tokens,
        window: usage?.window,
        targetPercent: config.targetPercent,
      })
      if (plan && decision === 'prune-only') {
        $.ui.log(`${outcomeLine(plan).replace('context-control', who)} · under ${config.targetPercent}% of the window, so no summary was needed`)
        if (agent) void refreshAgent($)
        return { messages }
      }

      // Summarize what's left; ask it to keep the pinned items' content.
      const { index, blocks } = indexWithBlocks(api)
      const pinned = index.items
        .filter(i => pinIds.has(i.id) && i.kind !== 'image')
        .map(i => ({ short: i.short, label: `${i.tool ?? i.kind} ${i.label}`, text: blockText(blocks.get(i.id) ?? { type: '' }) }))
        .filter(p => p.text)
      const result = await next({ ...e, messages, instructions: summaryInstructions(e.instructions, pinned) })
      if (plan || pinned.length) {
        const first = plan ? `pruned ${kindCount(plan.pruned)} (≈${fmt(plan.tokensSaved)} tok) first, then ` : ''
        const keep = pinned.length ? `; the summary was asked to keep ${pinned.length} pinned item(s)` : ''
        $.ui.log(`${who}: ${first}the summary ran${keep}`)
      }
      if (agent) void refreshAgent($)
      return result
    }

    const api = await $.session.messages({ as: 'api' })
    if ('deny' in api) return { skip: `context-control: can't read the conversation (${String(api.deny)}); nothing pruned` }

    const spec = instructions.slice(MARK.length)

    if (spec.startsWith('restore=')) {
      const texts = new Map<string, string>()
      for (const id of spec.slice('restore='.length).split(',')) {
        const o = await loadOriginal($, id).catch(() => undefined)
        if (o?.kind === 'tool-result' && o.text !== undefined) texts.set(o.id, o.text)
      }
      const r = planRestore({ rows: e.messages, api, texts })
      if (r.skipped.length) {
        $.ui.log(`context-control: not restored: ${r.skipped.map(x => `${x.id.slice(-8)} (${x.reason})`).join('; ')}`)
      }
      if (!r.restored.length) return { skip: 'context-control: nothing to restore' }
      await recordRestored($, r.restored).catch(err => $.ui.log(`context-control: couldn't record the restore (${String(err)})`))
      $.ui.log(
        `context-control: restored ${r.restored.length} result(s) in place · ≈${fmt(r.tokensAdded)} tok back · originals still saved`,
      )
      return { messages: r.messages }
    }

    const targets = new Set(
      spec === 'thinking'
        ? buildIndex(api).items.filter(i => i.kind === 'thinking').map(i => i.id)
        : spec === 'marks'
          ? await read($, marks)
          : spec.startsWith('ids=')
            ? spec.slice(4).split(',')
            : [],
    )
    const plan = planPrune({ rows: e.messages, api, targets, pinned: new Set(await read($, pins)), keepRecent: config.keepRecent })
    const skipped = skippedLine(plan)
    if (skipped) $.ui.log(skipped)
    if (!plan.pruned.length) return { skip: 'context-control: nothing to prune' }

    // Never prune what we couldn't save.
    try {
      await saveOriginals($, plan.originals, `a${await $.clock.now()}`)
    } catch (err) {
      return { skip: `context-control: couldn't save the originals (${String(err)}); nothing pruned` }
    }

    const gone = new Set(plan.originals.map(o => o.id))
    await setMarks($, list => list.filter(id => !gone.has(id)))
    $.ui.log(outcomeLine(plan))
    // Answered without next(e): no model summary runs.
    return { messages: plan.messages }
  }).catch(($, e, next) => {
    // Our hook failed: never block compaction, let the engine's own run.
    $.ui.log('context-control: prune hook failed; normal compaction ran instead')
    return next(e)
  })
}
