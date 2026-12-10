# context-control

See what fills your Claude Code context, and remove exactly the parts you don't need: one tool result, one screenshot, one stale thinking block at a time. No model-written summary is involved.

> **Status: pre-release (0.1.0), not yet verified in a live session.** The code passes its unit tests and `claude plugin validate`. It hasn't been run end to end, so expect rough edges and please report any errors you hit.

## Why

Claude Code's built-in tools are coarse. `/context` shows categories. `/compact` replaces the whole history with a lossy summary. `/clear` starts over. Most of a long session's context is usually old tool output: files read three times, test logs, screenshots. context-control lets you see that item by item and cut only what you choose.

## What it does

- **View**
  - `/ctx`: a breakdown of the context plus its largest items.
  - `/ctx all`: every item.
  - `/ctx tools`: tokens per tool.
  - `/ctx open`: a side pane next to the chat.
  - A status-line entry: `ctx 62% · results ≈61k · 2 marked ≈10k · warm 3m`.
- **Mark and pin**
  - Mark items to prune. Pin items so they're never pruned.
  - Marks and pins are kept with the conversation, so they survive a resume or rewind.
- **Prune, per item**
  - Tool results are replaced by a one-line stub, and each tool call keeps its result.
  - Images get a stub line.
  - Thinking is dropped from older responses.
  - The prune runs through the plugin's own compaction hook, with no model call.
- **Nothing is lost**
  - Originals are saved to the plugin's data folder before anything is removed. If saving fails, nothing is pruned.
  - Claude can fetch any original back with the `ctx_restore` tool.
  - You can view one with `/ctx show <id>`.
- **Cache-aware**
  - A prune changes the conversation, so the prompt cache is rebuilt from the first changed message. The plugin estimates that cost.
  - While the cache is warm, it asks whether to prune now, wait until the cache goes cold, or cancel.
- **Better `/compact`**
  - Manual and automatic compaction prune your marks first.
  - A summary runs only if the context is still over the target, and it's asked to keep your pinned items.

## Install

Requires a Claude Code build with function-hook plugins. It was developed against 2.1.337.

```sh
git clone https://github.com/AnanthaSNRao/context-control.git
claude --plugin-dir ./context-control
```

## Commands

| Command | What it does |
| --- | --- |
| `/ctx` · `/ctx all` · `/ctx tools` | Reports |
| `/ctx open` | The side pane. Keys: `f` filter, `s` sort, `m` mark/pin mode, `r` refresh, `a` apply, `c` clear marks |
| `/ctx mark\|unmark\|pin\|unpin <id...>` | Mark or pin by id (`/ctx unmark all` clears every mark) |
| `/ctx prune [id...]` | Prune the given ids, or the marked items if none are given |
| `/ctx prune-thinking` | Prune all older thinking, except pinned blocks |
| `/ctx prune cancel` | Cancel a prune that's waiting for the cache to go cold |
| `/ctx show <id>` | Show a pruned item's saved original |

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `targetPercent` | 60 | `/compact` skips its summary if pruning marks gets the context under this % of the window |
| `keepRecent` | 4 | Messages at the end of the conversation that are never pruned |
| `confirmWhenWarm` | true | Ask before pruning while the prompt cache is warm |
| `pruneOnCompact` | true | Prune marks on `/compact` and auto-compact, and ask the summary to keep pins |

## Known limits

- Removing an image or thinking block means rebuilding the whole message that holds it, so other unmarked images or thinking in that message go too. Those items are named in the transcript and saved. A rebuild that would drop a pinned item is refused.
- Pins kept through a summary are a request to the summarizer, not a guarantee.
- Token counts are estimates (marked ≈), scaled to match `/context`'s Messages total.
- Subagent contexts aren't handled yet.

## Roadmap

Suggestions (stale reads, large old output), undo for a whole prune, subagent contexts, and a marketplace entry.

## Credits

Ideas from [ContextPrune](https://github.com/uayten/ContextPrune), [snip](https://github.com/DouglasVulcano/snip), [claude-context-trim](https://github.com/kazini/claude-context-trim), [better-compact](https://github.com/AshishKumar4/better-compact) and [context-mode](https://github.com/mksglu/context-mode). No code is copied from them.

## Development

```sh
claude plugin validate .   # manifest and hooks checks
claude plugin test .       # unit tests
```

## License

MIT
