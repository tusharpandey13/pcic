# AGENTS.md

pcic compacts idle Claude Code agents that Paseo launches, while their prompt cache is warm. It is one Paseo server plugin, one hook script and a small CLI. [SPEC.md](SPEC.md) (rules R1..R53) is the contract.

## Using pcic (for agents)

- You do not run anything. When your session has been idle about 55 minutes with a large context, pcic sends you one message starting `[pcic checkpoint]`. It is a maintenance turn, not the owner and not a new task. For that turn only, start no work: run `awt state --now "..." --next "..."` (and `awt decide` / `awt note` where needed), then reply with exactly one line, `checkpoint saved` or `checkpoint failed: <reason>`. Record the owner's pending step as `--next`. `/compact` follows. The checkpoint's limits end with your reply: it is never the task or the latest request. Both pcic messages are hidden in the owner's chat.
- After a compaction, the summary and the framed awt record are context only. They are not a user request: take no action until the owner writes, then continue the owner's last real request (not the checkpoint). A line `pcic: this session was compacted after a pcic checkpoint...` confirms the checkpoint is over.
- If your owner's prompt is blocked with "pcic: this agent's prompt cache has likely expired", it is the owner's choice, not yours: they pick on the card in the Paseo app (resume, compact first, or continue from a checkpoint) or resend, `/compact` or `/clear` by hand. pcic sends their prompt for them after the pick. Do nothing and do not answer the card; if they ask, point them to `node bin/pcic.mjs config coldChoice ask|resume|checkpoint`.
- To exclude an agent from pcic, set the Paseo label `pcic=off` when creating it.
- Clear-and-respawn (only when config `g12.enabled` is true; off by default): a message starting `[pcic g12]` means your lineage reached a limit. At your next task boundary commit, run `awt state`, then `awt ref --kind handoff --title handoff <sha or path>`; that ref is your request. pcic then clears the session and sends a fresh start prompt built by `ens seed`, followed by your awt record. `pcic compact-me` asks for the same without a notice. pcic never answers a permission.

## Install and operate (for a person or an agent acting for them)

```sh
npm ci
paseo plugin install "$PWD" && paseo daemon restart
node bin/pcic.mjs install     # merges 4 hook entries into ${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json (idempotent, backup, `# pcic:hook` marker)
node bin/pcic.mjs doctor      # read-only; exit 0 only when everything is ok
node bin/pcic.mjs install --uninstall
```

Show the owner the target file before running `install` on their real settings. State and history live in `${PCIC_HOME:-${XDG_DATA_HOME:-~/.local/share}/pcic}` (`config.json`, `history.jsonl`, `pause.json`, `cards/` with the owner's blocked prompts at mode 0600). `history.jsonl` says what pcic did and why it skipped. `"enabled": false` in `config.json` turns everything off from the next sweep.

## Working on this repository

- `SPEC.md` is the contract. Change it in the same commit as behaviour. The traceability table at its end must stay true: `test/traceability.test.ts` fails when a named test id is missing.
- Write the test for a rule before the code for it. Tier T tests (`test/*.test.ts`) are offline and cost nothing: fake Paseo and clock in `test/harness.ts`, the real hook script as a subprocess, synthetic transcripts. Fixtures use the fictional `parsekit` project and made-up ids (`agt_0001`); never add real data.
- Run before committing: `npm test` (type check plus all offline tests). Output of long runs goes to a file; print the tail.
- Never run anything that spends model tokens or touches the owner's real `~/.claude/settings.json` or live Paseo daemon. `install` is tested against temp `CLAUDE_CONFIG_DIR` only. The live suite (`npm run test:e2e`, `test/e2e/`) needs `PCIC_E2E=1` (isolated daemon in a temp home) and `PCIC_E2E_PAID=1` for the cases that spend tokens, and the owner's approval first.
- Complexity is debt. Dependency-free where possible: the hook, CLI and shared helpers (`hook/`, `bin/`, and the helpers in `server/*.mjs`) are plain Node ESM; the plugin (`server/`, `index.server.ts`) is TypeScript, and the card UI is `index.client.tsx`, `client/` and `shared/` (the Paseo builder takes only those directories; `shared/` bans `node:` imports, so pure logic lives there and is tested offline). A new dependency needs a stated reason.
- Fail safe: on any doubt, send nothing and let the owner's message through. pcic sends on its own only the texts of R42 (plus, on the owner's click or `coldChoice`, their own blocked prompt, `/clear` and `/compact`), never passes `sourceAgentId`, sends only when the agent is idle (re-checked in the same tick), and never answers a permission request.
- History lines never hold prompts, replies, cwd or paths (R40); keep `record()` whitelisting fields. The owner's blocked prompt lives only in `cards/<id>.json` (R44), is dropped from the `.used` file and is never logged.
- Commits end with the `Co-Authored-By` line the tooling requires; do not push or publish without the owner.
