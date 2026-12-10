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
import { costLine, pruneCost } from '../src/cost'
import { blockText, buildIndex, indexWithBlocks } from '../src/model'
import { loadOriginal, saveOriginals } from '../src/offload'
import { planPrune, resolveIds, type PlanResult } from '../src/plan'
import { allReport, fmt, summaryReport, toolsReport } from '../src/report'
import { decideCompaction, summaryInstructions } from '../src/policy'
import { MARK, readSnapshot, readUsage, startPrune } from '../src/session'
import {
  DEFAULT_VIEW,
  FILTER_LABEL,
  nextFilter,
  paneHeader,
  paneRows,
  statusText,
  summarizeMarks,
} from '../src/ui/rows'
import type { CtxItem, PaneView, Snap } from '../types'

const PANE = 'context-control'

/** Settings from plugin.json's userConfig; set by `register` (a reload re-reads them). */
let config: Config = DEFAULTS
/** A prune waiting for the cache to go cold (lost on reload: the marks stay). */
let queued: { cancel: () => void; label: string } | undefined

// Bump a shape tag when that value's meaning changes: old stored values are then ignored.
const marks = atom({ plugin: 'context-control', key: 'marks' } as const, [], { shape: 'marks-1' })
const pins = atom({ plugin: 'context-control', key: 'pins' } as const, [], { shape: 'pins-1' })
const view = atom({ plugin: 'context-control', key: 'view' } as const, DEFAULT_VIEW, { shape: 'view-1' })
const snap = atom({ plugin: 'context-control', key: 'snap' } as const, null, { shape: 'snap-3' })
const queuedLabel = atom({ plugin: 'context-control', key: 'queued' } as const, null, { shape: 'queued-1' })

const USAGE =
  'context-control: /ctx [all|tools|open] · /ctx mark|unmark|pin|unpin <id...> · ' +
  '/ctx prune [id...] (no ids: the marked ones) · /ctx prune-thinking · /ctx show <id>'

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

async function showStatus($: EngineInterface): Promise<void> {
  const [s, m, p] = await Promise.all([read($, snap), read($, marks), read($, pins)])
  $.ui.status(statusText(s, new Set(m), new Set(p), queued ? `prune queued: ${queued.label}` : undefined))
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

  on('command.run', { command: 'ctx' }, async ($, e) => {
    const [verb = '', ...args] = e.args.trim().split(/\s+/).filter(Boolean)
    const known = ['', 'list', 'all', 'tools', 'open', 'pane', 'mark', 'unmark', 'pin', 'unpin', 'prune', 'prune-thinking', 'thinking', 'show']
    if (!known.includes(verb)) return { text: USAGE }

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

    if (verb === '' || verb === 'list') return { text: summaryReport(index, usage) }
    if (verb === 'all') return { text: allReport(index, usage) }
    if (verb === 'tools') return { text: toolsReport(index, usage) }

    const pinned = await read($, pins)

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

    const { hits, unknown } = resolveIds(args, index.items)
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
        return { text: await requestPrune($, hits, `ids=${ids.join(',')}`, `${hits.length} item(s)`) }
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
    const [s, m, p, v, q] = await Promise.all([read($, snap), read($, marks), read($, pins), read($, view), read($, queuedLabel)])
    const markSet = new Set(m)
    const pinSet = new Set(p)
    const items = s?.index.items ?? []
    const rows = paneRows(items, v, markSet, pinSet, e.props.bodyColumns)
    const sum = summarizeMarks(items, markSet, pinSet)
    const cost = s && sum.applicable.length ? costLine(pruneCost(s.index, sum.applicable, s.usage?.cache)) : ''
    const setView = (change: (old: PaneView) => PaneView) => update($, view, change)

    const press = (id: string) => (v.mode === 'pin' ? togglePin($, id) : setMarks($, list => toggle(list, id)))

    return (
      <Box flexDirection="column">
        <Text bold wrap="truncate">{paneHeader(s)}</Text>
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
          <Button key="refresh" plain hotkey="r" onPress={() => refresh($)}>
            refresh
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
          <Button key="apply" hotkey="a" variant="primary" onPress={() => applyMarks($).then(line => $.ui.toast(line))}>
            apply
          </Button>
          <Button key="clear" hotkey="c" onPress={() => setMarks($, () => [])}>
            clear marks
          </Button>
        </Box>
      </Box>
    )
  })

  on('session.compact', async ($, e, next) => {
    const instructions = e.instructions ?? ''
    // Subagents (main thread only for now) and summaries computed ahead: pass through.
    if (e.agentId !== undefined || e.trigger === 'precompute') return next(e)

    // /compact or auto-compact: marks first, then the summary only if still needed.
    if (!instructions.startsWith(MARK)) {
      if (!config.pruneOnCompact) return next(e)
      const api = await $.session.messages({ as: 'api' })
      if ('deny' in api) return next(e)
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

      const usage = (await readUsage($))?.usage
      const decision = decideCompaction({
        prunedTokens: plan?.tokensSaved ?? 0,
        tokens: usage?.tokens,
        window: usage?.window,
        targetPercent: config.targetPercent,
      })
      if (plan && decision === 'prune-only') {
        $.ui.log(`${outcomeLine(plan)} · under ${config.targetPercent}% of the window, so no summary was needed`)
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
        $.ui.log(`context-control: ${first}the summary ran${keep}`)
      }
      return result
    }

    const api = await $.session.messages({ as: 'api' })
    if ('deny' in api) return { skip: `context-control: can't read the conversation (${String(api.deny)}); nothing pruned` }

    const spec = instructions.slice(MARK.length)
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
