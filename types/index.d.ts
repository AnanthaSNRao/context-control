// context-control's state contract: every `$.state` value the mod keeps, and
// the plain-data types those values are made of. Modules import from here.

export type ItemKind = 'tool-result' | 'thinking' | 'image'

/** One prunable thing in the context. */
export type CtxItem = {
  /** Stable id: a tool result's tool_use_id; `th:`/`img:` + a content hash otherwise. */
  id: string
  /** What the user types: last 8 of a tool_use_id, or `th-xxxxxx` / `img-xxxxxx`. */
  short: string
  kind: ItemKind
  /** For a tool result, or an image inside one: the tool's name. */
  tool?: string
  /** For an image inside a tool result: that result's tool_use_id. */
  parentId?: string
  /** For a tool result: what makes two calls "the same" (tool + main input), when the tool has one. */
  key?: string
  /** With `key`: the part of the target it covered ('' = all of it, e.g. a Read with no range). */
  scope?: string
  label: string
  tokens: number
  /** 1-based user turn the item belongs to. */
  turn: number
  /** Index of the API message that holds it (`$.session.messages({ as: "api" })`). */
  msg: number
  isPruned: boolean
  isError?: boolean
}

export type ContextIndex = {
  items: CtxItem[]
  /** Number of user turns seen. */
  turns: number
  /** Tokens by kind, plus plain conversation text (prompts, replies, tool inputs). */
  totals: { toolResults: number; thinking: number; images: number; text: number; all: number }
  byTool: { tool: string; count: number; tokens: number }[]
  /** Estimated tokens of each API message, in order: what a change from message i re-caches. */
  msgTokens: number[]
}

/** What `$.session.usage()` answers, flattened for display. */
export type UsageSummary = {
  /** Input tokens of the last response, and the model's window. */
  tokens?: number
  window: number
  percent?: number
  /** /context's used categories (system prompt, tools, memory, messages...). */
  categories?: { id?: string; name: string; tokens: number }[]
  cache?: { isWarm: boolean; msLeft?: number; ttl: string }
}

/** How the pane filters, sorts, and what a press on a row does. */
export type PaneView = {
  filter: 'all' | 'suggested' | ItemKind
  sort: 'size' | 'order'
  mode: 'mark' | 'pin'
}

/** The latest read of the context, drawn by the pane and the status line. */
export type Snap = {
  index: ContextIndex
  usage?: UsageSummary
  /** `$.clock.now()` when read. */
  at: number
}

/** A subagent's context, as the pane shows it. */
export type AgentSnap = Snap & {
  agentId: string
  title: string
  /** Still running (its marks can still apply at its next compaction). */
  isLive: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'context-control': {
      /** Item ids marked for pruning; kept with the conversation. */
      marks: Shaped<string[]>
      /** Item ids never to prune; kept with the conversation. */
      pins: Shaped<string[]>
      view: Shaped<PaneView>
      snap: Shaped<Snap | null>
      /** What a prune waiting for the cache to go cold will remove, or null. */
      queued: Shaped<string | null>
      /** The subagent whose context the pane shows; null for the main conversation. */
      agentSel: Shaped<string | null>
      agentSnap: Shaped<AgentSnap | null>
    }
  }
}
