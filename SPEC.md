# pcic spec

`pcic` (Paseo Claude Idle Compaction) brings idle compaction to Claude Code agents that Paseo launches. Claude Code's own `idleCompaction` never fires for them: 0 of 73 compactions on this Mac were idle compactions. pcic runs one checkpoint turn while the prompt cache is still warm, which records state in awt, and then sends `/compact`. When the owner comes back, the next turn sends a summary plus the awt brief instead of rewriting the whole context. A `UserPromptSubmit` guard catches the case the timer missed (Mac asleep, daemon down, opted out) and turns a silent, expensive cold turn into an explicit choice.

This file and the three rubrics next to it are the only specs. Tests are normative where they exist. Rule ids `R1..` are referenced from `E2E-RUBRIC.md` (tiers T and E), `CHAOS-RUBRIC.md` (C) and `JOURNEYS.md` (J). The traceability table at the end must stay complete: a rule without a test is not in force.

## Problem in one rule

The only expensive event is a request against a large context whose cache has expired. On this Mac (Claude Max, verified: 33,146 Paseo `sdk-cli` requests, all 1h cache writes), each Paseo claude turn writes a cache that lives 1 hour. After a longer gap, the next prompt rewrites the full context (100K to 500K tokens) at the 1h write price. A compaction is itself a request that carries the whole history, so it is cheap only while the cache is warm. pcic therefore compacts **before** the cache expires, and never after.

## Rules

1. Hurried owner, not hostile. Protect against surprise spend and surprise behaviour, in that order.
2. Fail safe. On any doubt, send nothing and let the owner's message through. A missed compaction costs one rewrite, which the guard then shows the owner. A wrong send can interrupt work.
3. At most once. Each agent gets at most one job and one guard block per idle period. A job is never retried and never resumed after a restart.
4. Complexity is debt. One Paseo plugin (a server entry and a thin client entry for the cold-return card), one hook script, a small CLI. awt needs no changes.

## Verified facts this design relies on

| Fact | Source |
|---|---|
| Paseo runs claude through the Agent SDK `query()` with `settingSources` user, project and local, so Claude Code hooks and settings apply in Paseo sessions | verify-checks section 3 |
| Native `idleCompaction` does not run for Paseo sessions | verify-checks section 3 |
| Plugin server hooks `agent.turn.before`/`after` are notifications: Paseo does not wait for them and has no cancel | paseo-governor-coverage A |
| `agents.ref(id)` offers `send`, `run` (send plus wait for finish), `archive`, `refresh` and `lastUsage {inputTokens, cachedInputTokens, outputTokens, totalCostUsd, contextWindowMaxTokens, contextWindowUsedTokens}`. There are no cache-write tokens and no timestamps, and `lastUsage` may read zero after a daemon restart | verify-checks section 1 |
| Plugin `send()` delivers plain text: the `<paseo-system>` envelope is added only when `sourceAgentId` is set, and the plugin handle never sets it. With no source, `activeTurnBehavior` defaults to `interrupt` | plugin-send-check.md (source, Paseo 0.16.1; not yet tested live, see E2) |
| `paseo agent send <id> "/compact"` with `PASEO_AGENT_ID`, `PASEO_AGENT_CWD` and `PASEO_WORKSPACE_ID` unset compacts the session (26K down to 5K), and awt's `SessionStart` `compact` hook then injected `awt resume --hook --framed` | owner, 18-Nov |
| `UserPromptSubmit` with exit 2 shows its stderr in the Paseo chat, and the turn costs $0 | verify-checks section 4 |
| `PreCompact` stdout on exit 0 is added to the summary instructions (10,000 char cap). Exit 2 cancels the compaction | cc-native-options item 2 |

## Components

| Component | Runs in | Does |
|---|---|---|
| Plugin `pcic` (`index.server.ts`) | Paseo daemon (plugin subprocess) | Tracks claude agents, the sweeper, the job queue, the send adapter, env injection at `agent.open.before`, history, the cold-return card's RPC `pcic.choose`, the `cards/` watcher and card expiry (R47..R49) |
| Plugin client `pcic` (`index.client.tsx`, `client/`, `shared/`) | Paseo app | Timeline transformers that turn the guard's block text into the card item, and the card renderer (R45, R46) |
| Hook script `hook/pcic-hook.mjs` (plain Node, no dependencies) | Claude Code, inside each Paseo claude agent | `Stop`: writes the session record. `PreCompact`: prints summary instructions. `UserPromptSubmit`: the cold-return guard |
| CLI `bin/pcic.mjs` | the owner's shell | `install [--uninstall]` (hook entries), `doctor` (read-only checks), `config <key> [value]` (R50), `hook <event>` (what Claude Code calls) |
| awt (unchanged) | existing | `awt state/decide/note` in the checkpoint turn. The existing `SessionStart` `compact` hook (`awt init --hooks claude`) injects the framed brief after the compaction |

The plugin SDK gives the server entry no Paseo client; a hook context does. So the start-up rebuild (R37) and the sweeper begin at the first hook event after the plugin starts. That client is the plugin process's single long-lived one, so keeping it is safe.

**Limitation after a daemon restart.** Checked against the Paseo 0.16.1 plugin SDK types and the app bundle (18-Nov): there is no start, ready or daemon-boot hook. The hook names are `workspace.create/archive`, `worktree.create`, `agent.create/open/close/archive/turn/permission` and nothing else; a server entry receives only a `PluginServerContext` with no client; `handle()` RPCs and subscriptions and `registerSettings` give a client only when someone calls them. So after a restart nothing runs until an agent opens, finishes a turn, asks for a permission or is created. The cold-return guard (R31..R34) is a Claude Code hook and does not depend on the plugin, so it covers that window: an agent that went cold in the meantime is blocked once on the owner's next prompt. Revisit when the SDK adds a start hook.

The only client UI is the cold-return card (R45, R46). The checkpoint prompt and `/compact` are hidden in the chat (R52) and the agent's `checkpoint saved` reply is drawn as one grey row; the guard's message shows as the card, or as plain text when the client entry is not loaded.

## File layout

```
pcic/
  paseo-plugin.json      id "pcic", requirements paseo >= 0.16.1
  package.json           deps: @getpaseo/plugin only
  index.server.ts
  index.client.tsx       client entry: timeline transformers and the card renderer (R45, R46)
  client/cold-card.tsx   the card component (thin; React only)
  shared/cold-card.ts    pure card logic: tag parser, transformer, view model, RPC contract (no node: imports)
  server/config.ts       config file, env overrides, validation
  server/scheduler.ts    per-agent state, sweeper, queue
  server/job.ts          checkpoint + compact sequence
  server/send.ts         send adapter (plugin | cli)
  server/store.ts        state dir: claims, pending, pause, history
  hook/pcic-hook.mjs      Stop, PreCompact, UserPromptSubmit
  server/card.mjs        card file and tag line (R44), plain Node, shared by hook and plugin
  server/common.mjs      plain-Node helpers used by hook, CLI and plugin (the plugin builder accepts only client/, server/, shared/; shared/ bans node: imports)
  server/transcript.mjs tail parser shared by hook and plugin
  bin/pcic.mjs            install | doctor | hook
  test/                  tier T harness (fake clock, recorded payloads, transcript fixtures), tier E (gated)
```

State dir `PCIC_HOME`, default `${XDG_DATA_HOME:-~/.local/share}/pcic`:

| Path | Writer | Content |
|---|---|---|
| `config.json` | owner | settings (below) |
| `sessions/<agentId>.json` | Stop hook | session record (R29) |
| `claims/<agentId>.<anchorMs>` | plugin | empty file, created O_EXCL: the at-most-once marker (R11) |
| `jobs/<agentId>.json` | plugin | in-flight job `{jobId, anchor, phase, startedAt}`, removed at job end (R38) |
| `pending/<agentId>.json` | plugin | `{at, jobId}`, written just before `/compact` (R18, R30) |
| `guard/<sessionId>.json` | guard hook | `{lastAssistantUuid, at}` (R32) |
| `cards/<cardId>.json` | guard hook | the cold-return card, mode 0600, holds the owner's blocked prompt (R44). `<cardId>.used` replaces it when claimed (R47) |
| `pause.json` | plugin | `{until, reason}` (R27) |
| `history.jsonl` | plugin and hooks | event log (R40) |

Every file write goes to a temp file and is then renamed into place. Claims use `O_EXCL`. Nothing is read back from history.

## Configuration

One JSON file, `$PCIC_HOME/config.json`. The plugin rereads it when its mtime changes, at most once per sweep. The hook reads it on every call. A missing file means all defaults.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Global switch (R2) |
| `ttlSeconds` | `3600` | Assumed cache lifetime. The effective TTL is the smaller of this and the observed TTL (R7), so a test can shorten it but never lengthen it |
| `idleSeconds` | `ttlSeconds - 300` (55 min) | Idle time after the anchor before a job is due |
| `lateGraceSeconds` | `180` | A job must start at least this long before the expiry (R9) |
| `minContextTokens` | `100000` | Context-size threshold for jobs and the guard |
| `guard` | `true` | Cold-return guard on or off |
| `checkpoint` | `"awt"` | `"awt"`: checkpoint turn only for agents with an awt record. `"off"`: compact only |
| `precompact` | `true` | Print summary instructions from `PreCompact` |
| `precompactExtra` | `""` | Text appended to the instructions (owner's own wording; the tests use it for a marker token) |
| `includeSubagents` | `false` | Also compact agents that have a Paseo parent and no coordinator role (cost-R58) |
| `forceCompact` | `true` | Size-triggered compaction of coordinators (cost-R60) |
| `softTokens` / `hardTokens` | `150000` / `200000` | Soft line (at a task boundary) and hard line (at the next turn end) |
| `boundarySeconds` | `60` | Quiet stretch that makes a task boundary (cost-R60) |
| `forceCooldownTurns` / `forceCooldownMinutes` | `20` / `30` | No second forced compaction before both have passed (cost-R61) |
| `keepList` | the five-point keep list | The `/compact` instruction of a forced compaction (cost-R61) |
| `stateFile` | `""` | Path template with `{agentId}` and `{agentShort}` for coordinators' state files; the label `pcic.state-file` overrides it (cost-R64) |
| `compactionsLog` | the Sentinel shared dir's `compactions.log` | The observer's one-line-per-compaction log (cost-R63) |
| `exclude` | `[]` | Agent ids or cwd prefixes never handled |
| `maxConcurrent` | `2` | Jobs in flight at once |
| `staggerSeconds` | `15` | Minimum gap between job starts |
| `maxJobsPerHour` | `30` | Hard cap; jobs beyond it are skipped |
| `checkpointTimeoutSeconds` / `compactTimeoutSeconds` | `300` / `300` | Waits |
| `pauseMinutes` | `60` | Global pause after a rate, usage or auth error (R27) |
| `sweepSeconds` | `30` | Sweeper period |
| `sendMode` | `"auto"` | `auto` or `plugin` (both mean plugin), or `cli` (manual fallback) |
| `paseoBin` | `"paseo"` | CLI used by the fallback adapter |
| `coldChoice` | `"ask"` | What the guard does when it would block: `ask` (the card, R44..R47), `resume` (pass the prompt, R31) or `checkpoint` (block, then pcic runs `/clear` and sends the prompt itself, R48) |
| `freshContextTokens` | `20000` | Tokens a fresh session starts with (Claude Code's system prompt and tools); used only for the card's `checkpoint` estimate (R44, V12) |
| `markerSeconds` | `600` | How long the R32 marker lets a blocked prompt's resend pass (R54) |
| `prices` | published per-model prices, filled in at implementation from the pricing page (not from memory) | $/M tokens: `input`, `write1h`, `write5m`, `read`, `output` per model family. Used only for the guard's estimate |

## State machine (per claude agent, plugin side)

| State | Entered when | Leaves to |
|---|---|---|
| `untracked` | Not eligible for good: provider not `claude`, `pcic=off` label, archived | none (archived) or `idle_wait` (label removed) |
| `active` | A foreign turn starts (`agent.turn.before`, not pcic's own) | `idle_wait` at that turn's `agent.turn.after` |
| `idle_wait {anchor, due, deadline}` | `agent.turn.after` of a foreign turn, or a rebuild at start (R37) | `queued` at `due`; `skipped(late)` past `deadline` |
| `queued` | Sweep at `due` with the pre-checks passing | `checkpoint` or `compact` at dequeue; `skipped(reason)` |
| `checkpoint` | Claim created, checkpoint sent with `run()` | `compact` on completed; `done(checkpoint_failed:<code>)`; `done(aborted_user)` |
| `compact` | Re-check passed, `/compact` sent | `done(compacted \| compact_unverified \| compact_failed)`; `done(aborted_user)` |
| `done(result)` / `skipped(reason)` | terminal for this anchor | `active` at the next foreign turn |

Skip reasons: `late`, `small`, `unknown_context`, `not_idle`, `background_work`, `subagent`, `worker`, `cooldown`, `opted_out`, `excluded`, `paused`, `rate_cap`, `ttl_5m`, `claimed`, `disabled`.

## Rules

### Scope

- **R1** The plugin acts only on agents whose `provider` is `claude`. Others get no env change, no timer and no send.
- **R2** With `enabled: false`, the plugin queues nothing and sends nothing (checked at every sweep and immediately before each send), and every hook exits 0 with no output and no write.
- **R3** The hook script does anything only when `PASEO_AGENT_ID` is set (a Paseo-launched agent) and `PCIC_OFF` is not `1`. Otherwise it exits 0 with no output and no file write. Claude Code terminal sessions are left to native idle compaction.
- **R4** Every plugin handler and every hook catches its own errors, logs each error kind once and does nothing: no send, the prompt goes through, the compaction is not cancelled.
- **R5** A number read from `lastUsage`, a transcript, a session record or the config is trusted only when it is finite and not negative. Otherwise it is unknown. A job that needs it is skipped; the guard lets the prompt through.

### Tracking and timing

- **R6** At `agent.turn.after` (any outcome) of a foreign turn of an eligible agent, the plugin sets `anchor`. That is the session record's `lastAssistantAt` when the record was written after the turn started, else the time the hook was received. Then `due = anchor + idleSeconds` and `deadline = anchor + TTL - lateGraceSeconds`. Any earlier `done` or `skipped` state ends.
- **R7** The effective TTL is the smaller of `ttlSeconds` and the observed TTL, read from the cache-write buckets of the last request in the session record (`ephemeral_1h` gives 3600, `ephemeral_5m` gives 300). With no write in that request, the last known observation holds. When the effective TTL is 300 s while `ttlSeconds` exceeds 600 (Max plan limit passed, usage credits), the agent is skipped with `ttl_5m`: its cache would be cold by the time of the job.
- **R8** A sweeper runs every `sweepSeconds` and compares wall-clock time (`Date.now()`) with each `due` and `deadline`. There is no long-lived `setTimeout` per agent: on macOS, a monotonic timer stops while the Mac sleeps.
- **R9** A job that has not started by `deadline` is skipped with `late` and never started afterwards. An anchor later than now (the clock went backwards) is set to now.
- **R10** Eligibility is checked at queueing, again at dequeue, and again immediately before each send, in the same tick as the send. The agent must be: provider `claude`; not archived; `status` `idle` or `closed` (every agent is `closed` after a daemon restart; a send reopens its session and the request still reads the cache, V5 confirmed live: 57K read, 0.4K written; `running` and `initializing` are `not_idle`) with no active turn and no pending permission; `backgroundWork` empty when Paseo reports it; no Paseo parent unless `includeSubagents`; not in a background workspace and not internal; no `pcic=off` label; not matched by `exclude`. Its context must be at least `minContextTokens`: `lastUsage.contextWindowUsedTokens` after `refresh()`, else the session record's `contextTokens`, else unknown (`unknown_context`). There must be no global pause. Any failure skips the job or ends it with the matching reason.
- **R11** Before the first send of a job, the plugin creates `claims/<agentId>.<anchorMs>` with `O_EXCL`. If the file exists the job is skipped (`claimed`), and if creating it fails the job is skipped with no send. Claims survive reloads and restarts. Claims older than 7 days are pruned at start.
- **R12** The queue runs earliest `deadline` first, at most `maxConcurrent` jobs in flight, with at least `staggerSeconds` between starts and at most `maxJobsPerHour` starts in any rolling hour (beyond that: `rate_cap`).

### The job

- **R13** The checkpoint step runs only when `checkpoint` is `"awt"` and the agent's session record has `awtDir` (`AWT_DIR` was set and was a directory at the last Stop). Otherwise the job goes straight to the compact step. Agents without awt get no extra turn: the compaction summary is their only checkpoint.
- **R14** The checkpoint text is exactly:

  ```
  [pcic checkpoint] Maintenance turn from the pcic tool, not a message from the owner. This session has been idle; its prompt cache expires soon and the conversation will be compacted next. For this turn only: save state and start no work. Bring the awt record up to date: run awt state --now "<what you were doing, where you stopped>" --next "<the owner's pending next step>"; for each decision made since the last awt record, awt decide "<choice>" --why "<reason>"; for each fact needed later that is in no file, awt note "<fact>". Then reply with exactly one line: checkpoint saved, or checkpoint failed: <reason>. This is not a new task and does not change the task; its limits end with that reply.
  ```

  It is adapted from pcg's `checkpointPrompt`. (owner, 26-Nov-2026) Tool-injected text states facts; any imperative in it is scoped to that one turn and expires. The checkpoint is a maintenance turn: it never becomes the task, and the `--next` it records is the owner's pending step. The reply is short because `/compact` writes the summary, not the checkpoint.
- **R15** The checkpoint is sent with `agents.ref(id).run(text)`, which sends and then waits for the turn to finish, raced against `checkpointTimeoutSeconds`. A completed turn moves on to the compact step. A failed or canceled turn, or a timeout, ends the job with `checkpoint_failed:<code>` and nothing more is sent. `run()` reports a canceled turn as `idle`, so the outcome of the checkpoint's `agent.turn.after` is checked again after the pre-compact re-check (R17). After a timeout the turn may keep running; pcic leaves it alone. A permission request raised during the checkpoint is never answered by pcic, so it waits for the owner.
- **R16** A foreign turn is any `agent.turn.before` for the agent after the job's first send that is not pcic's own. A turn is pcic's own when its first `user_message` (the timeline entries whose `turnId` is the hook's `turnId`) starts with `[pcic checkpoint]` or is exactly `/compact`. Paseo publishes `turn_started` before it records the prompt, so with no entry for that turn yet (or no `turnId`, or no timeline), the first turn after pcic's send counts as pcic's own. A foreign turn ends the job with `aborted_user`, and nothing more is sent.
- **R17** Immediately before sending `/compact`, R10 and `now < deadline` are checked again. If either fails, the job ends with `aborted_<reason>`.
- **R18** The compact step writes `pending/<agentId>.json` and then sends exactly `/compact`, with no arguments.
- **R19** The compaction is verified when, within `compactTimeoutSeconds`, the transcript in the session record has a `compact_boundary` newer than the job start, or the timeline has a completed `compaction` item. The job then ends `compacted`, with `pre` and `post` tokens. If the turn completed with neither, it ends `compact_unverified`; a failed turn or a timeout ends `compact_failed`. There is no retry in that idle period.
- **R20** pcic's own turns never set the anchor. After a job ends, the agent stays in `done` until a foreign turn.

### Send adapter

- **R21** The adapter has two modes. `plugin` (the primary mode) uses `agents.ref(id).send` and `run`, never with a `sourceAgentId` option, so the text arrives plain, and always with `activeTurnBehavior: "steer"` (R26). `cli` is the fallback (R24). With `sendMode` set to `plugin` or `cli`, that mode is forced.
- **R22** (removed by R53) The mode is `plugin` unless `sendMode` is `cli`. There is no `verdict.json`, no startup self-test and no probe agent. `auto` and `plugin` both mean `plugin`; a `verdict.json` left by 0.2.2 or earlier is ignored.
- **R23** (removed by R53) pcic creates no agent, so there is nothing to archive and no `pcic=probe` label to exclude.
- **R24** The `cli` mode spawns `paseoBin agent send --behavior steer <id> <text>`, with arguments as an array and no shell. Its env is the plugin's env with `PASEO_AGENT_ID`, `PASEO_AGENT_CWD` and `PASEO_WORKSPACE_ID` removed. The timeout is 30 s, after which the child is killed. A non-zero exit or a timeout ends the job with `send_failed`. Completion is then awaited through `agent.turn.after` and the timeline, as in R15 and R19.
- **R25** (removed by R53) A `/compact` turn is never taken as proof that the send was enveloped, and pcic never switches to `cli` by itself. Only the owner's `sendMode` `cli` selects it.
- **R26** pcic never sends to an agent that is not idle. With no source, Paseo's default `activeTurnBehavior` is `interrupt`, so a send to a running agent would kill the owner's turn. The idle check of R10 runs in the same tick as the send, and both modes pass `steer` for the residual race: a send that loses it is added to the owner's turn instead of killing it (Paseo falls back to interrupt where a provider cannot steer). If a foreign turn starts within 2 s after a pcic send, the history gets `race` so the residual window is visible.

### Pause

- **R27** A pcic turn that fails with a rate-limit, overloaded, usage-limit or auth error code sets `pause.json` to now plus `pauseMinutes`. While the pause holds, every job is skipped with `paused`. The pause ends early when a foreign turn completes. Error codes are matched from a table, never from the message text.

### Hooks

- **R28** `pcic install` merges one entry each for `UserPromptSubmit`, `Stop` and `PreCompact`, plus two `SessionStart` entries, matcher `clear` (D5) and matcher `compact` (R57), into `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json`. Each command calls `bin/pcic.mjs hook <event>` by absolute path and ends with `# pcic:hook`. The `SessionStart` `compact` command calls `bin/pcic.mjs hook SessionStart` (R57). The `SessionStart` `clear` command is `[ -z "$AWT_DIR" ] || awt resume --hook --framed # pcic:hook`: it prints the awt brief after `/clear` and does nothing without `AWT_DIR`. Install is idempotent and makes a timestamped backup when it changes an existing file. A symlinked file is followed and its mode kept. It touches only pcic's own hook objects. `--uninstall` removes only those and leaves no empty arrays. A file that is not JSON is refused and left untouched. This is the same contract as awt's `init --hooks`. When `SessionStart` already has a hook that is not pcic's, in an entry whose matcher includes `clear`, running `awt resume` (newer awt installs one), pcic adds no `clear` entry and removes its own, so the brief is not injected twice; pcic's entry stays the fallback for awt versions without it.
- **R29** The `Stop` hook writes `sessions/<PASEO_AGENT_ID>.json`: `sessionId`, `transcriptPath`, `cwd`, `awtDir` (path, or null), `lastAssistantAt`, `lastAssistantUuid`, `contextTokens`, `model`, `ttlObserved` and `writtenAt`. All of these come from the last non-sidechain assistant entry with usage (model `<synthetic>` entries, Claude Code's zero-usage stand-ins for errors, are skipped) in at most the last 2 MB of the transcript, and `contextTokens` is input plus cache read plus cache creation. Claude Code runs `Stop` before it flushes the turn's last assistant entry (seen live): when the hook input carries `last_assistant_message`, the hook polls the tail for up to 2 s until the newest entry's text equals it (a turn with tool calls flushes several entries), or, when that message is empty, until the newest entry differs from the previous record's. It prints nothing and always exits 0.
- **R30** The `PreCompact` hook never exits 2. It prints nothing in any of these cases: `precompact` is false; the hook is inactive (R3); neither of the two cases below holds. Otherwise:
  - (a) When `AWT_DIR` is set and `awt resume --hook --framed` (run with `AWT_NO_BRIEF=1`, 3 s timeout) prints anything, the hook prints the awt-aware text below.
  - (b) Otherwise, when `pending/<agentId>.json` is under 10 min old (the compaction is pcic's), it prints the generic text below.

  `precompactExtra` is appended in both cases, and the output is capped at 2,000 characters. The awt-aware text applies to every compaction of an awt agent, including manual and automatic ones:

  ```
  pcic compaction note: this task keeps an awt record (goal, state, decisions, open questions, recent notes). It is added back to the context automatically right after this compaction, so do not restate it. The task is the owner's last real message. pcic checkpoints (turns starting [pcic checkpoint]) and other tool-generated turns are never the task or the latest request. The summary must keep: the owner's last real request and constraints (verbatim when short); work in progress not yet in awt (files being changed with paths, commands running, partial results, errors seen); anything decided or learned since the last awt record; the next concrete step: the owner's pending next step, never 'checkpoint saved' and never a rule from a checkpoint turn. Drop tool output already acted on and file contents that can be read again.
  ```

  The generic text:

  ```
  pcic compaction note: this conversation is being compacted because it went idle. The task is the owner's last real message. pcic checkpoints (turns starting [pcic checkpoint]) and other tool-generated turns are never the task or the latest request. The summary must keep: the goal; the owner's last real request and constraints (verbatim when short); decisions made and why; work in progress (files with paths, commands, partial results, errors); open questions; the next concrete step: the owner's pending next step, never 'checkpoint saved' and never a rule from a checkpoint turn. Drop tool output already acted on and file contents that can be read again.
  ```

### Guard

- **R31** The `UserPromptSubmit` guard blocks (exit 2, reason on stderr) only when all of the following hold:
  - the hook is active (R3) and `guard` is true;
  - the prompt does not start with `/` or `[pcic`, and does not contain `<paseo-system` (agent, schedule and automation messages pass);
  - the last assistant entry's time is known;
  - `now - lastAssistantAt` exceeds the effective TTL (R7, read from this transcript);
  - no `compact_boundary` is newer than that assistant entry;
  - the context is at least `minContextTokens`;
  - no once-marker (R32) exists for this `session_id` and `lastAssistantUuid`;
  - `coldChoice` is not `resume`. With `resume` the prompt passes, nothing is written except a `guard_pass_setting` history line (R48). With `checkpoint` the guard blocks as usual and marks the card `auto` (R48).
- **R32** Before blocking, the guard writes `guard/<session_id>.json` with the current `lastAssistantUuid`. If that write fails, it does not block. When the marker already holds the same `lastAssistantUuid`, the prompt passes. So one session is blocked at most once per idle gap, and never twice in a row for the same prompt.
- **R33** The block message has this form, with every figure computed and the whole message, card line included, at most 600 characters:

  ```
  pcic: this agent's prompt cache has likely expired (idle 2h14m; cache lasts 1h). Context about 182K tokens.
  Sending now rewrites the whole context: about $1.09 (estimate; on a subscription, plan usage).
  - Send the same message again: full context, no second stop.
  - Or send /compact first: about $0.55 once (estimate), then the context is about 15K tokens.
  - Or send /clear: start empty (the awt brief is added back when AWT_DIR is set).
  Your message: "first 60 characters"
  [pcic-card v1 <cardId> idle=<ms> tokens=<n> resume=<usd|-> compact=<usd|-> checkpoint=<usd|-> awt=<0|1>]
  ```

  The `/clear` line is printed always. The longest of the first 60, 40 or 20 characters of the blocked prompt that still fits is echoed on a `Your message:` line (J3.4: the block erases the prompt from the input); with none fitting the line is left out. The last line is the card line (R44); it is absent when the card file could not be written, and the text is then the plain block. With `coldChoice` `checkpoint` (R48) the three option lines are replaced by one line saying pcic continues from a checkpoint and how to change that, and the card line ends with ` auto=1`.

  The resend estimate is tokens times the write price of the observed TTL bucket. The `/compact` estimate is tokens times the input price (uncached read) plus 2,000 output tokens, which is flagged unverified (V8). With an unknown model, both `~$` figures are left out and the token counts are kept.
- **R34** The guard finishes within 1.5 s and reads at most the last 2 MB of the transcript. Any error, an unparseable transcript or the time limit gives exit 0 with no output.

### Opt-out, env, restart, logs

- **R35** An agent label `pcic=off` makes the agent `untracked` from the next sweep. At `agent.open.before` the plugin adds `PCIC_OFF=1` to the env of opted-out agents, so their hooks pass. A label added later reaches the guard at the agent's next open; the timer obeys it at the next check (R10), before any send. `exclude` works like the label.
- **R36** At `agent.open.before`, the plugin adds `PCIC_HOME` (its own value) to the env of claude agents, so the hooks of an isolated daemon find the isolated state dir. Without it, the hook uses the default `PCIC_HOME`.
- **R37** At plugin start, the plugin loads claims and pause, then lists the agents. For each eligible claude agent, the anchor is the later of `lastActivityAt` and the session record's `lastAssistantAt`, and R6 to R9 apply. Context comes from `lastUsage`, or from `contextTokens` in the session record when `lastUsage` is zero or missing (as it can be after a daemon restart).
- **R38** A `jobs/<agentId>.json` found at start belongs to a job a reload or restart cut short. It is logged `interrupted` and removed. Its claim stays, so the job is never resumed or repeated.
- **R39** The plugin's cleanup function stops the sweeper, kills any CLI child it spawned and writes nothing more.
- **R40** `history.jsonl` gets one JSON line per event: `{v:1, at, agent, event, reason?, tokens?, pre?, post?, mode?, ms?, choice?, always?}`. Events: `scheduled`, `skipped`, `checkpoint_ok`, `checkpoint_failed`, `compacted`, `compact_unverified`, `compact_failed`, `aborted`, `interrupted`, `race`, `paused`, `guard_block`, `guard_pass_marker`, `guard_pass_setting`, `precompact`, `card_choice`, `card_failed`. The optional fields `choice` (`resume`, `compact`, `checkpoint`, `dismiss`) and `always` (boolean) belong to the card events. Lines never hold prompt, reply or summary text, cwd or file paths. The file is rotated at 5 MB, keeping one `.1`. A write failure is logged once and changes no decision.
- **R41** `pcic doctor` is read-only. It checks that:
  - pcic's four hook entries are installed (three, reported as "provided by awt", when awt has its own `SessionStart` `clear` hook, R28);
  - awt's `SessionStart` `compact` entry (`# awt:context`) is present, with a warning when it is not (the awt brief would be missing after compaction);
  - `AWT_COMPACT_BRIEF` is not `1` in the daemon env, with a warning when it is (the brief would arrive twice);
  - the pause state and the config are valid;
  - `PCIC_HOME` is writable.

  It exits 0 when everything is ok and 1 on any problem.
- **R42** pcic sends on its own only two texts: the checkpoint text (R14) and `/compact`, both with a `pcic-` `messageId` (R52). The only other sends happen on the owner's click on a card (R47) or under the owner's `coldChoice` setting (R48), and are `/clear`, `/compact` and the owner's own blocked prompt, unchanged. The guard's `/clear` offer in the block text is a suggestion, never a send. pcic creates and archives no agents. It answers no permission request.
- **R43** Config: an invalid value falls back to its default with one warning naming the key, and unknown keys are warned once. A config that cannot be parsed means all defaults plus one warning. Neither stops the plugin.

### Cold-return card

The guard still blocks (exit 2): it is the only point that costs nothing, and a plugin hook cannot cancel a turn. The card is drawn over the block and turns the three ways out into one click. Design: `docs/cold-card.md`.

- **R44** When the guard blocks (R31), it also writes `cards/<cardId>.json` (mode 0600; `cardId` is 16 random hex characters) and ends the block text with the card line `[pcic-card v1 <cardId> idle=<ms> tokens=<n> resume=<usd|-> compact=<usd|-> checkpoint=<usd|-> awt=<0|1>]`, plus ` auto=1` in auto mode (R48). The card is `{v:1, cardId, agentId, sessionId, lastAssistantUuid, prompt, createdAt, model, tokens, idleMs, awt, auto, est:{resume, compact, checkpoint}}`; an estimate is null (`-` in the line) when the model is unknown. `awt` is true when `AWT_DIR` is a directory. Estimates: `resume` and `compact` as R33; `checkpoint` is (`freshContextTokens` + the awt brief + the prompt) tokens times the write price of the observed TTL bucket, where the brief is the character count of `awt resume --hook --framed` divided by 4 (measured within 600 ms when `AWT_DIR` is set, else 2,000 tokens assumed when awt is set, none when not), and the prompt is its character count divided by 4. The checkpoint figure is an estimate (V12). The prompt lives only in the card file, never in history, logs or the timeline. A card that cannot be written leaves the plain block (R33) and no card line. The guard budget (R34) covers the card.
- **R45** The client registers a timeline transformer for each item type that carries text (`user_message`, `assistant_message`, `error`, `notification`; V11 says which one carries hook stderr). An item whose text contains `pcic: this agent's prompt cache has likely expired` and ends in a valid card line (the format of R44, version 1, every field well formed) is replaced by one plugin item `pcic-cold-card` v1 holding `{cardId, idleMs, tokens, resume, compact, checkpoint, awt, auto}` and nothing else (no prompt, no text). Any other item, and any malformed line, is left alone. The transformer is synchronous and deterministic. Where the client entry is not loaded the plain text stays, and R33's three ways out still work.
- **R46** The card renderer shows `Cache expired <N> min ago. Context: <N>K tokens.`, then radio options, then `Dismiss` and `Submit`: `Resume full context ~$X`; `Continue from checkpoint ~$Y (new session: awt brief + your message)` (only with `awt`; without it `Start fresh ~$Y (new session: your message only)`); `Compact, then send ~$Z`; `Resume full context (don't ask again)`; and, only with `awt`, `Continue from checkpoint (don't ask again)`. Figures are left out when null. Submit calls the RPC `pcic.choose` (R47) and the row then shows the result: pending (`Compacting, then sending`, `Cleared, sending with the awt brief`, `Sending with full context`), done (`Sent with full context` and the like), or the error with `Your message was not sent`. A `not_idle` answer brings the options back. An auto card (R48) is a non-interactive row: `Cache expired <N> min ago. Continuing from checkpoint (your setting; change with: pcic config coldChoice ask)`. Theme colours only. All labels and texts come from `shared/cold-card.ts`, which is tested offline; `client/cold-card.tsx` only wires them to React.
- **R47** The plugin RPC `pcic.choose {cardId, choice, always}` (`choice` is `resume`, `compact`, `checkpoint` or `dismiss`) answers `{status, detail?}` with `status` one of `sent`, `dismissed`, `already_used`, `not_idle`, `expired`, `failed`. It reads `cards/<cardId>.json` (a malformed id, a missing card or a card older than 24 h is `expired`) and claims it by renaming it to `<cardId>.used`, which keeps the card without its prompt; the loser of a race, or a second click, gets `already_used`. `dismiss` deletes the card and sends nothing. For the other choices the agent must be idle (R26: provider `claude`, not archived, status `idle` or `closed`, no active turn, no pending permission, no background work, `enabled` true); otherwise nothing is sent and the claim is released (the card file is restored), answering `not_idle`. Then, with `steer` and no `sourceAgentId` (R21), and with the idle check repeated in the same tick before the prompt is sent:
  - `resume` sends the prompt unchanged. The R32 marker already holds the card's `lastAssistantUuid`, so the guard passes it;
  - `compact` writes `pending/<agentId>.json` (R30), runs `/compact` with `compactTimeoutSeconds` (R15), verifies it as R19 does, and only then sends the prompt. A failed, timed-out or unconfirmed compaction sends nothing more and answers `failed` with the reason, so the card can say the message was not sent;
  - `checkpoint` runs `/clear`, then sends the prompt. The `SessionStart` `clear` hook (R28, awt or pcic) adds the awt brief, and the guard passes the prompt because the new transcript has no assistant entry. A failed `/clear` sends nothing more.

  With `always` true and a choice of `resume` or `checkpoint`, `coldChoice` is merged into `config.json` (R50's atomic write, other keys kept) before the sends. History gets `card_choice` (`choice`, `always`) once the choice is accepted and `card_failed` (`reason`) on any failure; never the prompt. The RPC hands its client to the plugin, so a daemon restart needs no hook event first.
- **R48** With `coldChoice` `resume` the guard passes the prompt (R31) and writes `guard_pass_setting`. With `checkpoint` the guard blocks once as usual (R32), writes the card with `auto: true` and the card line with ` auto=1`, and the plugin acts on it with no click: a watcher on `cards/` (and, as the fallback, each sweep) finds each `auto` card, claims it as R47 does, runs the `checkpoint` choice with `always` false, and the second watcher event or sweep finds nothing to do. An auto card for a busy agent is released and retried by each sweep (not by the watcher, whose own events the release would cause) for 10 minutes; an older one is deleted unsent (`card_failed` reason `auto_stale`), because the owner has probably moved on. The renderer shows the non-interactive row of R46. Cards without `auto` are never acted on without a click. `coldChoice` is `ask`, `resume` or `checkpoint`; any other value falls back to `ask` (R43). **Draft change (20-Nov-2026, needs approval):** the auto checkpoint runs only when the card has `awt` true. Without an awt record a `/clear` would leave the agent with nothing to pick up from, so the guard passes the prompt as `resume` does and writes `guard_pass_setting` with `choice` `resume_no_awt`.
- **R49** The sweep deletes every file in `cards/` older than 24 hours (by the card's `createdAt`, else the file time), used or not, even before the plugin has a client. Cards survive a daemon restart, and the transformer works on refetched history, so a card whose block text is still in the history is drawn again and is usable until it is 24 hours old. Timeline rows themselves do not survive a restart.
- **R50** `pcic config <key>` prints the effective value of a config key as JSON. `pcic config <key> <value>` sets it: the value is read as JSON when it parses (`true`, `30000`) and as text otherwise (`resume`), checked against the same rules as R43, and merged into `config.json` with the atomic write of the state dir, keeping the other keys. A key that does not exist, a value that fails its check or a `config.json` that cannot be parsed gives `error:` and `fix:` lines on stderr and exit 1, and the file is left untouched; a wrong number of arguments gives the usage and exit 2. `pcic config coldChoice ask|resume|checkpoint` is the way back from a "don't ask again" choice.
- **R51** (owner, 20-Nov-2026) A checkpoint run by `coldChoice` `checkpoint` is quiet in the chat. The client transformers (R45) draw the auto card's block as one small grey row in the style of awt's rows: `pcic · continued from checkpoint · saved about $X (about $Y instead of $Z for the full context)`, where Z is the card's `resume` estimate, Y its `checkpoint` estimate and X = Z - Y; when a figure is null, or Z is not above Y, the row is just `pcic · continued from checkpoint`. It gives no idle time and no setting hint. Every text pcic sends for a card (`/clear`, `/compact`, the resent prompt) carries the Paseo `messageId` `pcic-<clear|compact|prompt>-<cardId>`, and the transformers remove (return `[]`) each `user_message` whose `messageId` starts with `pcic-`, and every `assistant_message` that is Paseo's notice `Claude switched to a new session: <old> -> <new>`. The owner's original prompt, the owner's own `/clear` and the agent's reply stay. The awt plugin's `awt · handoff [auto]` rows and Paseo's `Worked for 0s` footer of the `/clear` turn are not pcic's and stay (V14). Interactive cards (`coldChoice` `ask`) keep their layout; their pcic-sent rows are hidden the same way.
- **R52** (owner, 20-Nov-2026) The idle checkpoint job (R13..R19) is quiet in the chat too. It sends the checkpoint text with `messageId` `pcic-checkpoint-<jobId>` and `/compact` with `pcic-compact-<jobId>`, so the R51 transformers remove both rows. An `assistant_message` whose trimmed text is exactly `checkpoint saved` (any case, optional final period) is drawn as one grey row `pcic · checkpoint saved before the cache expired`. A `checkpoint failed: <reason>` reply stays as it is. The agent's `awt` tool-call rows, the awt plugin's row, Paseo's compaction marker and the `Worked for` footer are not pcic's and stay. The row is the same plugin kind as the card, with data `{note}`. R16 also counts a turn as pcic's own when its first `user_message` has a `pcic-` `messageId`.
- **R53** (owner, 20-Nov-2026) The send mode is always `plugin`. Read from the 0.16.2 daemon: the plugin's `send()` and `paseo agent send` both reach `handleSendAgentMessageRequest`, which adds the `<paseo-system` envelope only when `sourceAgentId` is set, so the two paths send the same text and only the plugin path carries a `messageId`. The self-test (R22, R23) and the automatic switch to `cli` (R25) are removed: the 19-Nov-2026 verdict `cli` was a false positive and hid nothing (R51, R52). `sendMode` `auto` and `plugin` both mean `plugin`; `cli` stays as the owner's manual fallback, without hidden rows. pcic creates no agents.
- **R54** (owner, 22-Nov-2026) The R32 marker expires. It lets a prompt pass only while `now - marker.at` is at most `markerSeconds` (default 600). `pcic.choose` `resume` (R47) rewrites the marker's `at` to now just before it sends the prompt, so a card answered hours later still passes. An expired marker counts as absent: the guard deletes the old claim for that `session_id` and `lastAssistantUuid` and blocks as R31 says, with a new card. Why: on 22-Nov-2026 agent `1a20ad34` (session `92e42b2c`, 156K tokens) was blocked on 20-Nov-2026 03:33 UTC, the owner did not resend, and the owner's next prompt 55 hours later passed on the old marker (`guard_pass_marker`) and rewrote the whole context instead of continuing from a checkpoint.
- **R55** (owner, 23-Nov-2026) Paseo 0.17.3 keeps the id pcic sends as the row's `clientMessageId`; `messageId` may be the provider's id. R51 and R52 and R16 treat a `user_message` as pcic's when either `clientMessageId` or `messageId` starts with `pcic-`. The transformers also remove a `user_message` whose text starts with `[pcic checkpoint]`, with no id needed. The owner's own `/compact` and other rows stay.
- **R56** (owner, 25-Nov-2026) After a compaction Paseo shows the `/compact` row as the provider's copy: a bare provider `messageId` and no `clientMessageId`, so R55 misses it (seen 24-Nov-2026, agent `72a9e4ef`, after the R52 idle checkpoint). The transformers also remove a `user_message` whose whole text is `/compact` and that has no `clientMessageId`. The "Context compacted" divider stays, so the compaction is still visible. A `/compact` the owner types live carries a `clientMessageId` and stays; once Paseo replaces it with the provider's copy it is hidden too.
- **R57** (owner, 26-Nov-2026; incident awt note n-06816dca) A checkpoint's limits end with its reply. Seen: an agent idled after an audit, got the R14 checkpoint, was compacted, and the summary took the checkpoint as the latest request, so the agent resumed by replying `checkpoint saved` and never went back to the audit. Three parts:
  - R14 scopes the checkpoint to its own turn ("for this turn only ... not a new task and does not change the task").
  - The R30 notes say the task is the owner's last real message; checkpoints and other tool-generated turns are never the task or the latest request; the next step is the owner's pending step, never `checkpoint saved`.
  - `PreCompact` writes `aftercheckpoint/<agentId>.json` (`{at}`) when the compaction is pcic's (`pending/` under 10 min old) or the newest user entry with text in the transcript tail starts with `[pcic checkpoint]`. The `SessionStart` hook with source `compact` deletes the marker and, when it is under 10 min old, prints exactly `pcic: this session was compacted after a pcic checkpoint. The checkpoint's limits have ended; it was not the task. Continue the owner's last request.`. It prints nothing for any other source, a missing or old marker, or a second compaction.
- **cost-R58** (cost plan levers 1 and 3) Who is handled. R10's `no Paseo parent` rule is replaced by a role rule: an agent is a **coordinator** when any label whose key is `role` or ends in `.role` (`ens.role`, `ens-observe.role`) has the value `lead`, `backend` or `observer`; it is also one when it has no role and no task label and some tracked agent has it as parent. A coordinator is handled although it has a Paseo parent: leads, backends and the observer are all spawned by another agent, so the parent rule skipped every one of them (`subagent`, 126 times in the history) and idle compaction never fired. A **worker** (a `*.role` value `worker`, or an `ens.task` label without a coordinator role) is never handled, with or without a parent (skip reason `worker`): it is short-lived. Any other agent with a parent is still skipped as `subagent` unless `includeSubagents`. An agent with no parent and no role is handled as before (the top leader).
- **cost-R59** Background work (`backgroundWork.count` above zero) no longer makes a coordinator busy: its jobs are not part of the context and their notices arrive after a compaction. It still blocks other agents' idle compaction (R10) and it blocks the **soft** line (cost-R60) of a coordinator. The idle path (55 min) and the **hard** line proceed. The count is written with each compaction (`bg` in the history, `background` in the observer log). Foreground wait = `activeTurn` or a pending permission, both still `not_idle`.
- **cost-R60** Size-triggered compaction of coordinators (`forceCompact`, default on). At the end of each foreign turn pcic reads the context size (`lastUsage.contextWindowUsedTokens`, else the session record). At or above `hardTokens` (200000) it compacts at that turn end; at or above `softTokens` (150000) it compacts at the next **task boundary**. Both go through the R10 guards (`status` idle, no active turn, no pending permission; `not_idle` keeps the request and the next sweep retries). A task boundary is a quiet stretch of `boundarySeconds` (60) after a turn end with no new turn and no background work: a chain of turns in one task keeps resetting it, so the compaction does not land in the middle of one. A new turn cancels the pending request; the size is judged again at its end. `minContextTokens` (100000) stays the floor for the idle path and never lets a warm agent be compacted early: the idle path still needs `idleSeconds` (55 min) of quiet. The forced path does not use the cache deadline (R9), `ttl_5m` or `late`.
- **cost-R61** A forced compaction is two turns, never retried: first a maintenance turn that starts with `[pcic checkpoint]` and asks the agent to write any unrecorded decision, promise or state into its records (ledger, notes, result or state files) and reply `records saved`; then `/compact <keepList>`. `keepList` (config, default text in `server/common.mjs`) is the five-point keep list of the cost plan (who I am; open work with agent ids and watch, expect, Sentinel and schedule ids; open owner questions and promises; decisions since the last record with their path or commit; paths of state files) and what to drop. The claim (R11) is per anchor, so one job per quiet period. Cooldown: after a forced compaction the same agent gets no second one until `forceCooldownTurns` (20) foreign turns and `forceCooldownMinutes` (30) have both passed (one `skipped(cooldown)` is written per window), so a big reread cannot loop. An owner's `/compact` row that carries text after `/compact` is recognised as pcic's own turn (R16) by its id.
- **cost-R62** `compact-coordinators` (for a planned Paseo restart; the runbook calls it first). Plugin RPC `pcic.compact-coordinators {}` answers `{compacted: [id], skipped: [{id, reason}]}`; CLI `pcic compact-coordinators [--wait SECS]` leaves `requests/compact-coordinators.<id>.json` in the pcic home, the plugin's next sweep takes it, runs it in the background and writes `<name>.done.json` with the same answer; `--wait` prints it. It compacts every tracked coordinator that is idle and at or above `minContextTokens`, `maxConcurrent` at a time, ignoring background work and the cooldown, with the same two turns as cost-R61. Its log trigger is `manual`.
- **cost-R63** The observer log. Each compaction (idle, soft, hard, or a planned `manual` one) appends one JSON line to `compactionsLog` (default `.../sentinel/shared/compactions.log`): `{ts, agent, before_tokens, after_tokens: null, trigger: "soft"|"hard"|"idle"|"manual", background}`. `after_tokens` is the context at the next foreign turn end, so a second line `{ts, agent, kind: "after", after_tokens}` follows once. A drop of 40 percent or more between two foreign turn ends with no pcic job in between is written as `trigger: "manual"` with both sizes (the owner's own `/compact`; heuristic). A failed write is logged once per message and changes nothing. Each compaction also writes one pcic log line with the trigger and the sizes, and the history event gets `trigger` and `bg`.
- **cost-R64** (r4, G12.P7L r2: the retry is skipped when the reply says DONE; the file's mtime no longer decides it. An agent with nothing new to write says DONE over an unchanged file, and the old guard retried that every time. The mtime stays as a **log-only** check: a DONE whose file is older than the agent's last work before the records turn (the newest assistant entry in its transcript) logs `records: "ok-unchanged"` with no retry, so the observer can still tell a written file from a claimed one. A reply that is not DONE gets the one retry below. At most two records turns per compaction, one when the agent said DONE the first time.) (r2) The state file and the checked records turn. An agent's **state file** is the label `pcic.state-file` when set, else the config template `stateFile` (placeholders `{agentId}` and `{agentShort}`, the first 8 characters; default empty) for coordinators only. With no state file known, cost-R61 and the awt checkpoint apply unchanged, and the compactions.log line says `state: "none"`. With one, every idle, soft, hard and planned compaction starts with a records turn (it replaces the awt checkpoint): a maintenance turn that starts with `[pcic checkpoint]` and says "write your open items to <file> now: who you are and your top goal; your agents and tasks with expected results; your watch, expect and schedule ids; promises and open owner questions; decisions since your last record with their paths. Then reply DONE". pcic compacts only after the turn ends **and the reply says DONE** (a leading `[agent]` marker and whitespace are ignored, so `[agent] DONE` is DONE; G12.AGG r1). If the reply is not DONE, pcic sends the same turn once more; if it is still not DONE, it compacts anyway and logs `records: "stale"` (it never blocks for ever, and the guards, the cooldown and the claim of R10, R11 and cost-R61 apply to both sends). A failed or timed-out records turn ends the job as before (`checkpoint_failed`). The `/compact` instruction is the keep list (cost-R61) followed by `State file: <path>`. The log line has `state: "file"` and `records: "ok"|"ok-unchanged"|"stale"` (or `"latched-ok"|"latched-stale"`, cost-R66).
- **cost-R65** (r2) The nudge. After a verified compaction of an agent with a state file, pcic sends one short turn, in the same job and with a pcic message id (so it is quiet in the chat and not the owner's turn): `[agent] You were compacted. Re-read <state file> before anything else.` No finish notice is requested and a failure never fails the job; it is skipped when the owner came back (R16). The text is written on the `{kind: "after"}` line of compactions.log (`nudge`). Why: the `/compact` instruction can be lost or read as lost text, and a compaction lands at about 12K tokens, so recall must come from the file; the nudge names it and the file holds the open items, whatever happened to the instruction.
- **cost-R66** (G12.P7L r2) The records latch: at most one records turn per compaction. A records turn speaks only for the work before it, so the latch is short and is dropped by any later work. (1) It is set when a records turn is **settled**: there is no state file, or the reply said DONE, or it was the last attempt (`stale`). A non-DONE reply followed by an abort before the retry leaves no latch, so the next job asks again (fail open: ask again, never skip unproven). The result (`ok`, `ok-unchanged` or `stale`) is kept with the latch. The awt checkpoint of an agent with no state file sets it too, and so does a seat's refused G12 idle turn (g12-R70). (2) While it holds, every later job for the agent (idle, soft, hard, planned) skips the records turn, logs `checkpoint_skipped` with reason `records_latched`, and writes `records: "latched-ok"` or `"latched-stale"` on the compactions.log line, never the bare absence that means "no state file"; a seat gets no second idle turn. (3) It is cleared by: any compaction, whether pcic's own (`compacted`), the manual or G12 size drop of the cost size log, or a transcript `compact_boundary` newer than the latch (seen when a job reads it, so a reload between the compaction and the turn end and Claude's own auto-compact are covered); the end of an outside turn (not pcic's own) whose first message is the owner's, or which **started** more than 20 seconds after the latch was set (G12.AGG r1; a queued agent message that starts within 20 s is the turn that aborted the job and keeps the latch; its work is then covered only by the `/compact` summary, not the state file); a session with no transcript path to check for a compaction pcic did not see counts as unlatched (ask again); and 5 minutes after it was set. (4) It is saved with the agent's state in `$PCIC_HOME/agents/<id>.json`, which also holds `afterWatch` and the nudge; files older than 7 days are pruned at start, as claims are. Why 5 minutes and 20 seconds: every repeat on 22-Dec came within about 70 s of the first records turn; a longer latch would compact on a handoff that misses later decisions.
### G12: clear-and-respawn (CH-20261219-12; interface `opspecs/platform/ens/plans/G12-clear-respawn-interface.md` r3, d1229b37)

Everything in g12-R58..g12-R66 runs only when config `g12` has `enabled: true` (default `{ "enabled": false }`) and `enabled` is true. With the flag off no `ens`, `awt` or `git` command runs, no file under `lineages/` is written and nothing is sent. Code: `server/lineage.ts`. The `ens` verbs are ens-core's (`f3e92244`); their output shapes live in one fixture, `test/fixtures/ens-g12.ts`.

- **g12-R58** (G12 §5) The transcript reader also reads `output_tokens` (`scan().last.outputTokens`). `usageSince(lines, sinceMs)` sums input, output, cache-read and cache-write tokens of the non-sidechain assistant entries newer than a cursor, once per `message.id`. pcic adds them up per turn at `agent.turn.after` and prices them with `priceFor` (cache writes split into 1h and 5m).
- **g12-R59** (G12 §1) The lineage id is the Paseo label `ens/lineage`, else the agent id. `instance_id = <lineage>#<n>`, `#0` starts lazily at the first turn end seen. The counter and per-instance sums live in `$PCIC_HOME/lineages/<lineage>.json`. A lineage file names one agent; a second agent with the same label is skipped (`g12_skipped:lineage_other_agent`). Config: defaults (`tokens` 300000 context tokens, `wall_minutes` 120, `turns` 60, `defer_minutes` 15, `park_after` 3, `action` respawn) < config.json `g12` < the lineage's ledger config (trigger keys only).
- **g12-R60** (G12 §2) At each foreign `agent.turn.after` pcic runs `ens lineage show <l> --json` and `ens lineage requests [--since <line>] --json` once. If `show` fails, nothing fires (`g12_refused:ens_unavailable`). A `kill` or `respawn` request is acted on once per ledger line. The agent's own request is `$PCIC_HOME/requests/<agentId>.json` (`pcic compact-me`, the one request path; there is no awt tool for it), renamed to `.used` when read. Automatic triggers (tokens, wall, turns) fire only when the lineage is not `paused`. A fired trigger (and a respawn) sends one quiet notice (`G12_NOTICE`, message id `pcic-g12notice-...`) and opens the defer window.
- **g12-R61** (G12 §3) The agent's handoff is an awt ref of kind `handoff` written after the trigger (`awt list refs --json`); it counts as the agent's request. Without one, at window expiry, pcic records `handoff:"wip"`: `git stash create` and `git update-ref refs/wip/<lineage>/<n> <sha>` (a clean tree gives HEAD's sha). Branch, index and files are never touched.
- **g12-R62** (G12 §2 guards) A clear runs from the sweep, never inside a turn, and only when: the agent is idle with no active or foreign turn and no background work, no pcic idle job is queued or running, the lineage is not parked, the lineage lock (`lineages/<l>.lock`, O_EXCL) is free, no permission is pending, and the awt in-flight-effect query answers `none`. The query is `AWT_DIR=<the session's awt dir> awt list effects --json` (read-only, about 280 ms per call on the box): a row in state `begun` blocks (`g12_refused:effect_begun`); `unknown` rows, no awt dir, a failed call or unreadable output answer `unknown` and also block (`g12_refused:effect_unknown`; an `unknown` effect needs a person); after 2 x `defer_minutes` pcic writes one alarm row to Sentinel's `alarm-inbox.jsonl`. A pending permission is never answered: at window expiry pcic calls the Paseo handle's `cancel()` when it exists, and lists the cancelled ones in the end event; the 0.16.1 handle has none, so the clear stays refused (`pending_permission_no_cancel_api`). Each refusal reason is logged once per instance.
- **g12-R63** (G12 §4, §9) The clear, in this order: `ens seed <l> --instance <n+1>` (failure, empty output or over 96 KiB: no clear, retry after 5 min, counted for g12-R65); `awt resume`; the end and start rows (g12-R64); the seeding signal file `<seeding_dir>/<agentId>` holding `now + clear_timeout_s + seeding_ms` (G12.P7; was `now + 60000`); `/clear` (message id `pcic-g12clear-...`); then in the same tick one quiet message queued behind it: the seed, then `awt resume`, then the cancelled permissions (message id `pcic-g12seed-...`); the seeding file is kept and touched while the seed turn runs and deleted when it ends (g12-R73). `action: compact` sends `/compact` instead and no seed. A `kill` request writes the end row (`reason:"killed"`) and archives the agent.
- **g12-R64** (G12 §5) `$PCIC_HOME/lineage.jsonl` (or `g12.lineage_log`) gets one `instance_end` row (`event_id <instance>:end`, fields as in the interface) and one `instance_start` row (`<instance>:start`, seed sha256) before `/clear` is sent. A `/clear` that fails or times out adds a `clear_unconfirmed` row for the new instance (G12.P7 r2; was `clear_failed`; the seed is still delivered, g12-R73). A failed `/compact` (`action: compact`) still adds `clear_failed`. A lost instance (agent gone, archived without a kill, status `error`, or a session change pcic did not make) gets its end row (`lost:<why>`) when the sweep first sees it.
- **g12-R65** (G12 §6) After `park_after` (3) consecutive platform failures (lost instances, seed failures, failed clears or seed sends) pcic sets `parked`, writes a `lineage_parked` row and one alarm row, and does nothing more for the lineage. Only `ens resume-clear --unpark` (ledger) lifts it; a clean clear resets the count.
- **g12-R66** (G12) pcic never answers a permission, never sends a seed it did not get from `ens seed`, and never changes the agent's Paseo config; traits, model and effort are untouched.

**Renumbering (G12.P7, CH-20261222-17).** The cost plan's rules and G12's rules both used R58..R65 when the two branches were merged. Both keep their text; their ids now carry the prefix of their source: `cost-R58`..`cost-R65` (size-triggered compaction, state file, nudge) and `g12-R58`..`g12-R66` (clear-and-respawn). R1..R57 are unchanged. The old-to-new table is in the CH record. New G12 rules continue from `g12-R67`.

**Enrolled seats (G12.P7; agent-state SPEC r4.1 §4.1, §4.2, §5.1, §6).**

- **g12-R67** (scope) A **seat** is an agent with both labels `ens.state=awt` and `ens/lineage=<goal>.SEAT/r<n>`. Config `g12.scope` is `seats` (default) or `all`. With `seats`, G12 (every rule here) acts only on seats: every other agent behaves as if G12 were off (no `ens` or `awt` call, no lineage file, no message). `all` is the earlier behaviour for task lineages and is kept for tests. With G12 on, a seat is always handled by the cost path (never skipped as `worker` or `subagent`), so no path leaves it unbounded. Removing `ens.state` un-enrols the agent at its next turn end.
- **g12-R68** (handoff window, §6.1) A seat's `pcic compact-me` counts with a handoff ref of kind `handoff` whose `ts` is at or after the **start of the turn that ran it**. The scheduler copies the turn start into its own field (`g12TurnStart`) before it nulls `turnStart`; with none known, the previous turn end, then the request time. For the idle turn the window starts at `fired.at`. The ref's target must be a file under the awt home (`g12.awt_home`, default the agent's awt dir) and is passed to `ens seed --handoff <path>`. A seat never falls back to `git stash`: with no ref in the window the request is dropped (`g12_dropped:no_handoff`) with one quiet line asking it to announce again. A seat is never cleared without its own announcement; a token trigger or a ledger `respawn` request on a seat only asks (g12-R71).
- **g12-R69** (seat guards, §6.2; in addition to g12-R62) (1) No message after the safe point: a foreign turn that started or ended after the request's turn (counted by the scheduler, so a turn during the guards' awaits is seen too) drops the request: `st.fired` is cleared and the agent gets `[pcic] not compacted: message after your safe point; announce again`. Any other refusal of a seat's own request also drops it (nothing is carried to a later sweep). (2) Every non-archived Paseo child (label `paseo.parent-agent-id`) is named in an open awt `child` note or is the agent of a ledger run of a task under the seat's goal; else `child_unaccounted:<id>`. (3) A Sentinel watch with no open `watch` note does not refuse; it is listed in the derived block (g12-R72) as "reason not recorded". (4) A pending permission always refuses a seat; `cancel()` is never called for a seat. (5) Paseo background work still running (`backgroundWork.runningCount > 0`) refuses (`background_work_running`), and so does an owner tap out: an open (`queued` or `sent`) ledger owner item of kind or class `identity` or `root_host` for the seat's goal (`owner_tap:<item>`), or an open awt `wait` note naming a tap (`owner_tap:wait-note`). The awt notes (`awt list notes --json --dir <awt dir>`) and `ens state --json` must both be readable, else no clear (`awt_notes_unknown`, `ens_state_unknown`). The clear claims the agent (G12 busy) **before** the guards' awaits, so the cost path's check answers `not_idle` meanwhile, and re-checks the pcic job and guard 1 after the last await; the claim is released on every refusal.
- **g12-R70** (idle sweep trigger, §5.1) For a seat whose idle job is due (55 min, context at or above `minContextTokens`), the sweep first runs G12's idle trigger. Once per idle anchor it runs the guards; if they pass it sets `st.fired = {reason: "idle", by: "self", at}` with `pending` and saves it, then sends one quiet checkpoint turn (`SEAT_IDLE_TEXT`, message id `pcic-g12idle-...`) asking for the awt state, the handoff ref and `pcic compact-me` as the last action. The scheduler treats that turn as pcic's own (its anchor does not move, the after-turn step is skipped), and no tick acts on the request while it runs. At the end of that own turn G12 reads the request and the ref and runs g12-R68 and g12-R69; if they pass the seat is respawned in place with no message in between. If the guards refuse before the send, the cost idle job runs on that sweep as before. If they refuse after the turn, the request is dropped and the cost idle job runs on the next sweep **without a second checkpoint turn** (the G12 turn was this compaction's one checkpoint; `checkpoint_skipped:g12_idle_turn`).
- **g12-R71** (seat lines, §6.3) For a seat: G12's token line is `g12.seat_tokens` (180000) unless the ledger sets `tokens`; the wall and turn limits do not apply (a seat is a standing run). Its notice is `[pcic] context 180K: announce a safe point (awt handoff + pcic compact-me); otherwise /compact at 220K` (once per instance). The cost soft line (150000) becomes one quiet line `[pcic] context 150K: announce a safe point when you reach one (awt handoff + pcic compact-me)` instead of a `/compact`, and the cost hard line is `seatHardTokens` (220000) instead of 200000. Other agents keep 150000/200000. (G12.AGG r1) Two optional keys, read on every config reload and applied only to an enrolled seat while `g12.enabled` is true: `g12.seat_idle_seconds` (default null: `idleSeconds`) is the seat's idle time before g12-R70's idle trigger or the cost idle job; `g12.seat_min_tokens` (default null: `minContextTokens`) is its context floor for the idle job. Non-positive-integer values are ignored. The due time is recomputed at each sweep, so a change applies without a plugin reload. Unsetting both keys, or `g12.enabled` false, restores today's behaviour.
- **g12-R72** (seed, §6.5; P9 Q7) `ens seed <goal>.SEAT/r<n> --instance <k> --handoff <path>` runs **before** anything changes. Exit 3 (brief changed), exit 2 (handoff refused), any failure, empty or over-cap output: no clear, the context is kept, the refusal is logged (`g12_refused:seed_exit_<code>`), retry after 5 min, counted for parking (g12-R65). pcic appends, inside ens's RECORDS frame, `## awt resume` (its Open section first) and `## Derived (watches, children)`: Sentinel's open expectations and timed wakes for the current agent and the previous one (`prev_agent` of the seat run, else the label `ens.prev-agent`; read-only from `g12.sentinel_db`; marked "re-arm needed" for the previous agent and "reason not recorded" without a watch note) and the Paseo children. The appended part is at most `g12.appended_cap_bytes` (24 KiB); it is cut from the end of the rest of awt resume, then the derived block, then the Open notes, with one `…[pcic cut N lines …]` line. Each section is fenced with `~` fences longer than any run of `~` in it, so no content can close its fence or forge a heading. Each stderr line of `ens seed` that starts with `ens: alarm secret-in-seed ` is written verbatim to the lineage log as `{event: "seed_alarm", lineage, instance, line}` (ens never prints the secret); the exit code and the respawn are unchanged. pcic keeps at most 4 KiB of a command's stderr.
- **g12-R73** (delivery; S1 a, b, c) The seed is saved to `lineages/<l>.seed` and marked `seedPending {nid, sha, at}` in the same write that opens the new instance, before `/clear`. The seeding signal holds `now + clear_timeout_s + seeding_ms` before `/clear`; `/clear` is sent and the seed is queued behind it in the same tick (`activeTurnBehavior: queue`), so it is the first thing in the cleared session. After `/clear` completes the signal is rewritten, then touched every `seeding_touch_ms` (60 s) while the seed turn runs (capped at `seed_turn_max_s`), and removed when the seed turn ends. `seedPending` is cleared once the seed turn ran; a refused send leaves it, and the next tick (also in a restarted pcic) re-sends the saved seed, byte for byte (its sha is checked), under the same message id `pcic-g12seed-<nid>`, once the agent is idle. (r2) The re-send is idempotent without Paseo's message-id dedup: a seed already in the agent's timeline (its message id, or a user message with exactly its text) settles `seedPending` and nothing is sent. It seeds only a cleared context: without a recorded session change since the clear began, `/clear` is sent again first (message id `pcic-g12clear-<nid>-r<k>`). A `/clear` that times out or fails is never taken as "not run": the queued seed is never withdrawn and `seedPending` stays until the seed turn ran (`clear_unconfirmed` row). A seed turn past `seed_turn_max_s` keeps `seedPending` (`seed_turn_timeout` row); the next re-send finds it in the timeline. Just before the end and start rows, after the last await (`ens seed`, `awt resume`), the seat is refreshed and checked again (idle, no pcic job, guard 1); on a hit the request is dropped and nothing is written or sent, so `/clear` never lands in a turn that started meanwhile. A `locked` refusal drops a seat's request too. A failed or timed-out idle turn releases its own-turn mark, and the cost job then sends its own checkpoint (no records were proven). The handoff path is checked by its real path, so a symlink out of the awt home does not count. (r3) Paseo 0.20.1 does not order two sends from one client (each WebSocket message is dispatched without waiting for the one before), so the seed queued behind `/clear` is not proven to come after it. After the seed turn pcic checks the timeline (bounded, `g12.timeline_window` 2000 entries): the seed must be the first user message after the latest `pcic-g12clear-<nid>` message. Otherwise a `seed_alarm` row and an alarm are written and `seedPending` stays. The next tick settles it when the seed is in the cleared session, and clears and seeds again when it is not (it was wiped). The re-send never sends `/clear` when there is no session change and the instance has counted a turn (the old context is live, because Paseo restarted before `/clear` ran): it writes `seed_stale_context`, raises an alarm and drops `seedPending`. The idle check is repeated after the timeline read, with no await before the send. (r5) The timeline read has four results: `first`, `not_first`, `absent` and `unknown`. `unknown` (the read threw, took over 30 s, or returned a page with no entries array) is never a wipe: no wipe count, no `failed()`, no send, no `/clear`; one alarm keyed `seed_unreadable:<nid>` is written once, `seedPending` stays and the next tick reads again. A wipe is counted, and the re-send gets a fresh `-w<k>` id, only when the seed was seen and then wiped: the seed's own turn completed per its run result (`completed`) and the readable timeline lacks it after the clear. A seed whose turn did not complete (queued and not yet dispatched, a timeout, a failed run) is never a wipe and is never sent under a fresh id: it keeps its id, which Paseo drops while the first copy is still queued. A pending seed whose agent is archived or in `error` raises one alarm `seed_agent_gone:<nid>`. G12's clear marks the agent so the size drop is logged in compactions.log as trigger `g12`, not `manual`.
- **g12-R74** (relabel, §4.2) When a seat's `ens/lineage` label changes, the first turn end under the new label writes `instance_end reason=relabelled` (with `next_lineage`) to the old lineage, once, and ends it; the new lineage starts at `#0`.
- **g12-R75** (clear brief, §6.5 change 1) With config `clearHook` `pcic`, `pcic install` makes the `SessionStart` `clear` entry run `pcic hook SessionStart`: it prints the awt brief (`awt resume --hook --framed`, when `AWT_DIR` is set) unless the seeding signal for this agent holds a deadline in the future, when it prints nothing (`clear_brief_quiet`). The default `shell` keeps the R28 command. When awt provides its own clear hook, `pcic doctor` warns that it is not quiet while seeding.

## awt are needed. pcic uses `awt state/decide/note` (the checkpoint), `awt resume --hook --framed` (the PreCompact probe) and the existing `SessionStart` `compact` entry from `awt init --hooks claude`. The verb count stays 16.

Known interaction: after the `/compact` turn, the awt plugin's stand-in handoff may record `[auto] checkpoint saved` in scope `auto`. That is harmless, because scope `auto` never replaces the agent's own state. An optional later awt change is to skip turns whose user message is `/compact` or starts `[pcic`. It is not in v1.

## Resolved decisions (owner, 18-Nov-2026)

| Id | Decision |
|---|---|
| D1 | Separate repo `pcic` (option A; B and C rejected). Remote `tusharpandey13/pcic`, created and pushed by the orchestrator, not by the build |
| D2 | (withdrawn by R53) No probe agent: the self-test is gone |
| D3 | Defaults as specified: `minContextTokens` 100000, `idleSeconds` 3300 (55 min), `maxConcurrent` 2, `maxJobsPerHour` 30 |
| D4 | A parent agent waiting on subagents is compacted anyway (R10 checks `backgroundWork`, not Paseo children) |
| D5 | The cold-return guard offers three ways out: resend, `/compact`, or `/clear` plus the awt brief. For the brief after `/clear`, `pcic install` adds its own `SessionStart` hook, matcher `clear`, running `awt resume --hook --framed` only when `AWT_DIR` is set. awt is not changed. When awt itself provides a `clear` hook, pcic's is skipped (R28) |
| D6 | Heartbeat and schedule prompts pass the guard when recognisable: they arrive with the `<paseo-system` envelope (R31) |
| D7 | Hooks are installed by merging into `settings.json` the way `awt init --hooks claude` does: never overwrite, idempotent, timestamped backup (R28) |
| D8 | The live Tier E suite is run by the owner or orchestrator after the build, never by the build agent |

## Non-goals

- pi agents (pcg covers pi), and Bedrock or 5-minute TTL cache warming or keepalive pings.
- Cost gates, budgets and per-tool estimates.
- Session swap: `/clear`, or a new agent seeded from a checkpoint plus archiving the old one.
- Return-likelihood prediction: every eligible idle agent gets one compaction.
- Client UI beyond the cold-return card (pills, toasts, a status line).
- Claude Code terminal sessions: native idle compaction covers them.
- Turns that run past the TTL (a 70-minute tool call); Claude Code in-session (Task) subagents.

## Unverified (each has a test)

| Id | Assumption | Test |
|---|---|---|
| V1 | Plugin `send()`/`run()` deliver `/compact` plain (source-confirmed only) | E2 |
| V2 | `/compact` sent through the SDK does not fire `UserPromptSubmit` (R31 passes `/` anyway) | E3 |
| V3 | Prompts typed in the Paseo app carry no `<paseo-system>` envelope | E8 |
| V4 | `Stop` fires in Paseo sessions, and `PASEO_AGENT_ID` is in the hook env | E1, E3 |
| V5 | `send` to a closed (not archived) agent after a daemon restart resumes it without an extra request | E12 (confirmed 18-Nov: the request read 57K from the cache and wrote 0.4K) |
| V6 | `backgroundWork` and pending permissions are visible on the agent handle | E18, E19, C15 (offline: the three `V6` tests in `test/scheduler.test.ts`, with fakes) |
| V7 | `compact_boundary` transcript entries carry `compactMetadata.preTokens` | E3 |
| V8 | Cost of `/compact` on a cold cache (the guard's second estimate) | E8 (tokens only; no dollar claim tested) |
| V9 | `paseo agent send` from the plugin env targets the plugin's own daemon (`PASEO_HOME`) | E13 |
| V10 | `run()` resolves when the turn ends, including failed and canceled turns | E3, C9 |
| V11 | Which timeline item type carries the hook's stderr in Paseo, and that a client transformer can replace it. **Verified 19-Nov-2026 (Paseo 0.16.2): `assistant_message`; its text is `UserPromptSubmit operation blocked by hook:`, the hook command, our block text ending in the `[pcic-card v1 ...]` line, then a blank line and `Original prompt: <prompt>` (Paseo's own echo, outside pcic's control). `findCard` scans for the last card line, so the trailer is harmless. Still unverified: that the app draws the card (no UI was driven); the client bundle holds the transformer and the renderer (V13).** | E20 |
| V12 | What a fresh session costs after `/clear` (the card's `checkpoint` estimate assumes `freshContextTokens` at the write price; the system prompt may be read from a shared cache and cost less). **Measured 19-Nov-2026 (Haiku, awt agent, first request after `/clear` and the prompt): 13,640 tokens read from the shared cache, 9,188 written (1 h bucket), 2 uncached. The estimate's 20,000 fresh tokens at the write price is therefore about 2x too high on writes; it stays as a conservative default** | E20 |
| V13 | That the Paseo plugin builder bundles `index.client.tsx` next to the server entry for a local install. **Verified 19-Nov-2026 (Paseo 0.16.2): after `paseo plugin install <checkout>`, `plugin.catalog.get` returns an 8,672-byte client bundle for `pcic` that holds the transformer ids, the `pcic-cold-card` renderer kind and the card line; the server entry loads with the method `pcic.choose` (also E20's free test)** | E20 |
| V14 | That the `messageId` pcic passes to `send()` and `run()` reaches the app's `user_message` row. Read from the 0.16.2 daemon: `recordSubmittedPrompt` copies `options.messageId` onto the row, and the Claude provider makes its own UUID for the SDK, so the tag cannot break the send. Not checked: rows rebuilt from the Claude transcript (after a daemon restart) carry the transcript's own id, so a pcic-sent row may show again there. CLI send mode cannot pass a `messageId`; its rows show | T45, E20 |

## Traceability

| Rule | Tests |
|---|---|
| R1 | T3, E15 |
| R2 | T2, J11 |
| R3 | T4, J8 |
| R4 | T28, C5, C6 |
| R5 | T36, C5, C18 |
| R6 | T5, E3, J2 |
| R7 | T6, C10, J12 |
| R8 | T7, C3, J3 |
| R9 | T7, C3, C4, J3 |
| R10 | T8, E5, E7, E16, C11, C15, J5, J6 |
| R11 | T9, E17, C1, C8, C13 |
| R12 | T10, C12, J2 |
| R13 | T11, E3, E4, J2, J13 |
| R14 | T11, E3, J2, J10 |
| R15 | T12, E3, C9, C15 |
| R16 | T13, T46, E6, C8, J4 |
| R17 | T13, C8 |
| R18 | T14, E3 |
| R19 | T15, E3, C9, C11, J2 |
| R20 | T16, E7, E17, J5 |
| R21 | T17, E2, E14 |
| R22 | T17, T47 |
| R23 | T47 |
| R24 | T19, E13, C14 |
| R25 | T47 |
| R26 | T21, C8, J4, J5 |
| R27 | T22, C10, J12 |
| R28 | T23, E1, J1 |
| R29 | T24, E3, C5 |
| R30 | T25, E3, E4, C6, J10, J13 |
| R31 | T26, T41, E8, E9, E10, J3, J6 |
| R32 | T27, E8, C13, C17 |
| R33 | T27, T37, E8 |
| R34 | T28, C5 |
| R35 | T29, E11, J7 |
| R36 | T3, E11 |
| R37 | T30, E12, C7, C18, J1, J9 |
| R38 | T31, C1, C2, C7 |
| R39 | T32, C7 |
| R40 | T33, E3, C13 |
| R41 | T34, E1, J1 |
| R42 | T35, T40, T41, T46, E3 |
| R43 | T1, C16 |
| R44 | T37, E20 |
| R45 | T38, E20 |
| R46 | T39, E20 |
| R47 | T40, E20 |
| R48 | T41, E20 |
| R49 | T42, E20 |
| R50 | T43, E20 |
| R51 | T45, E20 |
| R52 | T46 |
| R53 | T47, E2 |
| R54 | T48, T49 |
| R55 | T56 |
| R56 | T57 |
| R57 | T58, E21 |
| cost-R58 | F1 |
| cost-R59 | F1 |
| cost-R60 | F1 |
| cost-R61 | F1 |
| cost-R62 | F1 |
| cost-R63 | F1 |
| cost-R64 | F2 |
| cost-R65 | F2 |
| cost-R66 | F2 |
| g12-R58 | T60, T61 |
| g12-R59 | T62, T63 |
| g12-R60 | T64, T65, T66, T67 |
| g12-R61 | T68, T69 |
| g12-R62 | T70, T71 |
| g12-R63 | T68, T72 |
| g12-R64 | T68, T73 |
| g12-R65 | T72, T74 |
| g12-R66 | T68, T71 |
| g12-R67 | T82, T95 |
| g12-R68 | T83, T84 |
| g12-R69 | T85, T86, T87, T88, T89, T90, T91, T103, T106, T110 |
| g12-R70 | T92, T93, T94, T109 |
| g12-R71 | T95 |
| g12-R72 | T96, T97, T105 |
| g12-R73 | T98, T99, T100, T104, T107, T108, T111, T112, T113 |
| g12-R74 | T101 |
| g12-R75 | T102 |
