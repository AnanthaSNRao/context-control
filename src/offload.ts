// Originals of pruned items, kept on disk so nothing pruned is lost:
//   <CLAUDE_PLUGIN_DATA>/sessions/<session id>/index.json      what's saved, and each apply
//   <CLAUDE_PLUGIN_DATA>/sessions/<session id>/items/<id>.json one Original each
// The index logic is pure (mergeIndex, findEntry); the rest is thin `$` I/O.
import type { EngineInterface } from 'claude-code'

import type { Original } from './plan'

export type IndexEntry = Omit<Original, 'text' | 'image'> & { applyId: string; at: number; file: string }

export type OffloadIndex = {
  version: 1
  items: Record<string, IndexEntry>
  /** Each prune, oldest first: what it removed (pruned + collateral). */
  applies: Apply[]
}

export type Apply = {
  applyId: string
  at: number
  ids: string[]
  /** Ids put back in place, with when. */
  restored?: Record<string, number>
}

export const emptyIndex = (): OffloadIndex => ({ version: 1, items: {}, applies: [] })

/** A file name for an item id (ids hold `:` and `.`). */
export const fileFor = (id: string): string => `${id.replace(/[^A-Za-z0-9_-]/g, '_')}.json`

export function mergeIndex(index: OffloadIndex, originals: readonly Original[], applyId: string, at: number): OffloadIndex {
  const items = { ...index.items }
  for (const o of originals) {
    const { text: _t, image: _i, ...meta } = o
    items[o.id] = { ...meta, applyId, at, file: fileFor(o.id) }
  }
  return { ...index, items, applies: [...index.applies, { applyId, at, ids: originals.map(o => o.id) }] }
}

/** Record that `ids` are back in place. */
export function markRestored(index: OffloadIndex, ids: readonly string[], at: number): OffloadIndex {
  const set = new Set(ids)
  return {
    ...index,
    applies: index.applies.map(a => {
      const hit = a.ids.filter(id => set.has(id) && !a.restored?.[id])
      if (!hit.length) return a
      return { ...a, restored: { ...a.restored, ...Object.fromEntries(hit.map(id => [id, at])) } }
    }),
  }
}

/** Ids of an apply that can still go back in place: tool results not yet restored. */
export const restorable = (index: OffloadIndex, a: Apply): string[] =>
  a.ids.filter(id => !a.restored?.[id] && index.items[id]?.kind === 'tool-result')

/** The apply `/ctx undo` restores: the newest with something restorable. */
export function undoTarget(index: OffloadIndex): Apply | undefined {
  return [...index.applies].reverse().find(a => restorable(index, a).length > 0)
}

/** An apply by its number in the history (1 = newest) or its id. */
export function findApply(index: OffloadIndex, ref: string): Apply | undefined {
  const n = Number(ref)
  if (Number.isInteger(n) && n >= 1) return [...index.applies].reverse()[n - 1]
  return index.applies.find(a => a.applyId === ref)
}

/** An entry by full id or short id (the newest when a short id repeats). */
export function findEntry(index: OffloadIndex, idOrShort: string): IndexEntry | undefined {
  const typed = idOrShort.trim()
  return index.items[typed] ?? Object.values(index.items).filter(e => e.short === typed).sort((a, b) => b.at - a.at)[0]
}

// ---- I/O -------------------------------------------------------------------

const READ_CHUNK = 4 * 1024 * 1024 - 1024

async function sessionDir($: EngineInterface): Promise<string> {
  const env = await $.process.hookEnv()
  const data = env.CLAUDE_PLUGIN_DATA
  if (!data) throw new Error('no plugin data folder')
  return `${data}/sessions/${await $.session.id()}`
}

const decodeBase64 = (b64: string): Uint8Array => {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** Read a text file of any size: `$.fs.read` answers at most 4 MiB at a time. */
async function readAll($: EngineInterface, path: string): Promise<string> {
  const { size } = await $.fs.stat(path)
  if (size <= READ_CHUNK) return $.fs.read(path)
  const parts: Uint8Array[] = []
  for (let offset = 0; offset < size; offset += READ_CHUNK) {
    const { base64 } = await $.fs.read(path, { as: 'bytes', offset, length: Math.min(READ_CHUNK, size - offset) })
    parts.push(decodeBase64(base64))
  }
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    all.set(p, at)
    at += p.length
  }
  return new TextDecoder().decode(all)
}

export async function readIndex($: EngineInterface): Promise<OffloadIndex> {
  const path = `${await sessionDir($)}/index.json`
  if (!(await $.fs.exists(path))) return emptyIndex()
  const parsed = JSON.parse(await readAll($, path)) as OffloadIndex
  return parsed.version === 1 ? parsed : emptyIndex()
}

/** Save originals, then the index. Throws if anything can't be written: the caller must not prune then. */
export async function saveOriginals($: EngineInterface, originals: readonly Original[], applyId: string): Promise<void> {
  const dir = await sessionDir($)
  for (const o of originals) await $.fs.write(`${dir}/items/${fileFor(o.id)}`, JSON.stringify(o))
  const at = await $.clock.now()
  const index = mergeIndex(await readIndex($), originals, applyId, at)
  await $.fs.write(`${dir}/index.json`, JSON.stringify(index))
}

export async function loadOriginal($: EngineInterface, idOrShort: string): Promise<Original | undefined> {
  const entry = findEntry(await readIndex($), idOrShort)
  if (!entry) return undefined
  return JSON.parse(await readAll($, `${await sessionDir($)}/items/${entry.file}`)) as Original
}

export async function recordRestored($: EngineInterface, ids: readonly string[]): Promise<void> {
  const index = markRestored(await readIndex($), ids, await $.clock.now())
  await $.fs.write(`${await sessionDir($)}/index.json`, JSON.stringify(index))
}
