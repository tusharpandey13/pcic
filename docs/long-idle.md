# Cold returns: clear and load a handoff, never `/compact` (spec draft, 19-Nov-2026)

Status: **draft, awaiting owner approval.** Nothing here is built.

## Owner request

> we also need to account for sessions that have been inactive for a long time, i dont wanna do a `/compact` for them, if they were not auto compacted, they should be cleared and pcg-like context loading should happen

## Why

Once a session has gone cold without pcic's warm compaction, a `/compact` reads the whole context uncached, at the input price, and also pays for a summary. For example, a 200K-token context on `opus-5-5` costs about $0.80 + $0.04, just to shrink it. Clearing costs nothing. A handoff built from the transcript on disk needs no model call. pcg does the same in pi: it continues from a handoff instead of carrying the old context.

## Scope

- **In scope:** every cold return, meaning a prompt blocked by the guard (R31: idle beyond the cache lifetime, no compaction since the last reply, context ≥ `minContextTokens`).
- **Out of scope:** pcic's warm path. At 55 minutes idle it runs the checkpoint turn and then `/compact` while the cache is still warm. That is cheap (cache read) and stays as it is.

## Behaviour

1. **No compact option on a cold return.** The card's "Compact, then send" and the text guard's `/compact` line are removed. The card offers:
   - **Continue from handoff ~$Y** (first and default): clear, load the handoff, send your message.
   - **Resume full context ~$X.**
   - **Continue from handoff (don't ask again).**
   - **Resume full context (don't ask again).**
   - Dismiss.
2. **Continue from handoff.** The plugin sends `/clear`. pcic's `SessionStart` (`clear`) hook then adds the handoff (below) to the new session's context. Then the plugin sends your blocked prompt unchanged. The awt brief is added as today when the task has an awt record.
3. **Handoff, built by the hook, no model call.** It is read from the previous session's transcript, the path in the agent's session record, within the 2 MB tail limit (R34). Capped at 16,000 characters (about 4K tokens). It holds:
   - the session's first user prompt, up to 1,000 characters (the goal);
   - the last 3 user prompts, verbatim, up to 1,500 characters each;
   - the last assistant text reply, up to 3,000 characters;
   - files the session edited or wrote (`Edit`/`Write`/`NotebookEdit` paths, the last 30 unique);
   - the last 10 Bash commands, one line each, up to 200 characters;
   - working directory, git branch, idle time;
   - the full previous transcript's path, with the instruction "read it only if something above is missing".

   Prompts and replies come only from the owner's own transcript and go only into the owner's own session context. They are still never written to `history.jsonl` (R40).
4. **When the handoff is injected.** Only on a `/clear` that pcic itself sent for a cold return, marked by a `handoff/<agentId>.json` claim written just before the send and consumed by the hook. A `/clear` you type yourself stays a plain clear, plus the awt brief as today. One exception: within 10 minutes after a guard block, a `/clear` you type also gets the handoff. This covers the text-only fallback when the plugin client isn't loaded.
5. **Don't ask again.**
   - `coldChoice: "handoff"`: the guard still blocks (the clear has to run first), and the plugin clears, loads the handoff and sends without a card. A notification row says so.
   - `coldChoice: "resume"`: unchanged, the guard lets the prompt through.

   The 0.2.0 value `"checkpoint"` is read as `"handoff"`.
6. **Text fallback (no plugin client).** The message offers two ways out: send again for the full context (~$X), or type `/clear` and send again, which gets the handoff under rule 4 (~$Y).
7. **Estimate `~$Y`:** (`freshContextTokens` + handoff characters / 4 + prompt tokens) × the write price, labelled an estimate. V12 measures the real fresh-session cost and calibrates `freshContextTokens`.

## Questions for the owner

1. **Card or automatic.** Should a cold return continue from the handoff without asking, so `coldChoice` defaults to `"handoff"`? Or show the card with handoff first (`"ask"`, the 0.2.0 default)? pcg's equivalent, `autoContinue`, is off by default.
2. **Long idle only, or every cold return.** Should only sessions idle for much longer than the cache lifetime (for example over 6 h) clear, with plain cold returns keeping the resume option first? The draft applies the same rule to every cold return, because past the cache lifetime the cost of resuming is the same whether the gap was 2 h or 2 days.

## Changes when approved

- **SPEC:** R31 (`coldChoice` `handoff`), R33 (text without `/compact`), R44–R48 (card options and handoff path), new R51–R53 (handoff content, claim, `/clear` window), V12 kept.
- **Hook:** `SessionStart` `clear` handler builds the handoff.
- **Plugin:** the `checkpoint` choice becomes `handoff` and the `compact` choice is removed.
- **Tests:** handoff content and caps; prompts never in history; claim consumed once; a plain owner `/clear` gets no handoff outside the window; the `checkpoint` alias.
- **Live:** extends E20 with the handoff path, a few cents.
