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
- **Suggest**
  - Flags likely-safe items with `[?]`: results of a call that ran again later (the same file read, command, search or fetch), large tool results 3+ turns old, and old images and thinking.
  - Suggestions are only flags: nothing is removed until you accept one, which marks it.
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
- **Undo**
  - `/ctx history` lists each prune. `/ctx undo` puts the last prune's tool results back in place, and `/ctx restore <n|id...>` does the same for an older prune or single items.
  - Images and thinking can't be put back in place (a rebuilt message carries text only). They stay viewable with `/ctx show`, and Claude can fetch them with `ctx_restore`.
- **Cache-aware**
  - A prune changes the conversation, so the prompt cache is rebuilt from the first changed message. The plugin estimates that cost.
  - While the cache is warm, it asks whether to prune now, wait until the cache goes cold, or cancel.
- **Subagents**
  - `/ctx agents` lists subagents with how full each one's context is. `/ctx agent <n>` (or `t` in the pane) shows one agent's context. The pane refreshes it while the agent runs.
  - Marks and pins work on an agent's items too. Because a plugin can't compact a subagent on demand, its marks apply at that agent's own next compaction, which uses the same rules as `/compact`.
- **Better `/compact`**
  - Manual and automatic compaction prune your marks first.
  - A summary runs only if the context is still over the target, and it's asked to keep your pinned items.

## Install

Requires a Claude Code build with function-hook plugins. It was developed against 2.1.337.

At the prompt of a Claude Code terminal session:

```
/plugin install context-control --marketplace AnanthaSNRao/context-control
```

Answer `y` to add the marketplace, then pick a scope (user is the default). The settings screen comes next; the defaults are fine. The plugin is active right away, with no restart.

From a shell instead:

```sh
claude plugin install context-control --marketplace AnanthaSNRao/context-control
```

In the desktop app, where `/plugin` doesn't run: click + next to the prompt box, then Plugins, Add marketplace with `AnanthaSNRao/context-control`, then Add plugin.

To run it from a clone while working on it:

```sh
git clone https://github.com/AnanthaSNRao/context-control.git
claude --plugin-dir ./context-control
```

## Commands

| Command | What it does |
| --- | --- |
| `/ctx` · `/ctx all` · `/ctx tools` | Reports |
| `/ctx open` | The side pane. Keys: `f` filter (incl. suggested), `s` sort, `m` mark/pin mode, `r` refresh, `t` switch context (main or a subagent), `a` apply, `c` clear marks, `g` mark all suggested |
| `/ctx suggest` · `/ctx suggest mark` | List suggestions with reasons, or mark them all |
| `/ctx mark\|unmark\|pin\|unpin <id...>` | Mark or pin by id (`/ctx unmark all` clears every mark) |
| `/ctx prune [id...]` | Prune the given ids, or the marked items if none are given |
| `/ctx prune-thinking` | Prune all older thinking, except pinned blocks |
| `/ctx prune cancel` | Cancel a prune that's waiting for the cache to go cold |
| `/ctx show <id>` | Show a pruned item's saved original |
| `/ctx agents` · `/ctx agent <n\|main>` | List subagents; show one's context (the pane follows) |
| `/ctx history` | Every prune in this session, newest first |
| `/ctx undo` · `/ctx restore <n\|id...>` | Put pruned tool results back in place (the last prune, prune *n* from the history, or given items) |

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `targetPercent` | 60 | `/compact` skips its summary if pruning marks gets the context under this % of the window |
| `keepRecent` | 4 | Messages at the end of the conversation that are never pruned |
| `confirmWhenWarm` | true | Ask before pruning while the prompt cache is warm |
| `pruneOnCompact` | true | Prune marks on `/compact` and auto-compact, and ask the summary to keep pins |
| `autoSuggest` | true | Show suggestions in the pane, status line and `/ctx` |
| `largeResultTokens` | 2000 | Tool results at least this big and 3+ turns old are suggested |

## Known limits

- Removing an image or thinking block means rebuilding the whole message that holds it, so other unmarked images or thinking in that message go too. Those items are named in the transcript and saved. A rebuild that would drop a pinned item is refused.
- Pins kept through a summary are a request to the summarizer, not a guarantee.
- Token counts are estimates (marked ≈), scaled to match `/context`'s Messages total.
- Undo puts tool results back in place, but not images or thinking. A restore that would drop a live image in the same message is refused.
- A subagent's marks can't be applied on demand; they apply when that agent next compacts. A finished agent's context is gone, so there's nothing to prune there. Agent figures come from the agent's own token count and aren't calibrated against `/context`.

## Roadmap

- Restoring images and thinking in place, if the engine lets a rebuilt message carry them.
- Pruning a subagent on demand, if an API for it appears.
- Prevention at ingress: trimming large tool results before they enter the context.

## Credits

Ideas from [ContextPrune](https://github.com/uayten/ContextPrune), [snip](https://github.com/DouglasVulcano/snip), [claude-context-trim](https://github.com/kazini/claude-context-trim), [better-compact](https://github.com/AshishKumar4/better-compact) and [context-mode](https://github.com/mksglu/context-mode). No code is copied from them.

## Development

```sh
claude plugin validate .   # manifest and hooks checks
claude plugin test .       # unit tests
```

Type-checking needs the engine's types, which Claude Code writes to `.claude-plugin/types/` once it has loaded the plugin (for example with `--plugin-dir`). Then run `npx -p typescript@5 tsc -p .`. CI runs validate and the tests on every push and pull request.

## License

MIT
