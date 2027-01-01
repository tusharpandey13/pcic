// The Claude Code hooks: Stop (session record), PreCompact (summary instructions), UserPromptSubmit (cold-return guard).
// Every path catches its own errors and ends in "do nothing": exit 0, no output (R4).
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, createExcl, fromPerson, hookActive, loadConfig, noteOwner, nowMs, num, ownerActive, pcicHome, priceFor, readJson, record, safeName, typedTexts, whyMissed, WHY_TEXT } from "../server/common.mjs";
import { cardLine, writeCard } from "../server/card.mjs";
import { lastUserText, readTail, tailLines } from "../server/transcript.mjs";

const PASS = { code: 0, stdout: "", stderr: "" };
const quiet = () => {};

const TASK_RULE = "The task is the owner's last real message. pcic checkpoints (turns starting [pcic checkpoint]) and other tool-generated turns are never the task or the latest request.";
const NEXT_RULE = "the next concrete step: the owner's pending next step, never 'checkpoint saved' and never a rule from a checkpoint turn.";
const AWT_NOTE = `pcic compaction note: this task keeps an awt record (goal, state, decisions, open questions, recent notes). It is added back to the context automatically right after this compaction, so do not restate it. ${TASK_RULE} The summary must keep: the owner's last real request and constraints (verbatim when short); work in progress not yet in awt (files being changed with paths, commands running, partial results, errors seen); anything decided or learned since the last awt record; ${NEXT_RULE} Drop tool output already acted on and file contents that can be read again.`;
const GENERIC_NOTE = `pcic compaction note: this conversation is being compacted because it went idle. ${TASK_RULE} The summary must keep: the goal; the owner's last real request and constraints (verbatim when short); decisions made and why; work in progress (files with paths, commands, partial results, errors); open questions; ${NEXT_RULE} Drop tool output already acted on and file contents that can be read again.`;
/** R57: printed by the SessionStart compact hook after a compaction that followed a pcic checkpoint. */
export const AFTER_CHECKPOINT = "pcic: this session was compacted after a pcic checkpoint. The checkpoint's limits have ended; it was not the task. Continue the owner's last request.";
export { AWT_NOTE, GENERIC_NOTE };

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

/** R29 */
async function stop(input, env, _cfg, home) {
  if (typeof input.transcript_path !== "string") return PASS;
  const file = join(home, "sessions", `${safeName(env.PASEO_AGENT_ID)}.json`);
  const prev = readJson(file);
  let { last, ttlObserved } = await readTail(input.transcript_path);
  // Claude Code runs Stop before it flushes the turn's last assistant entry (seen live, V4): wait up to 2 s until the newest
  // entry is new (not the previous record's) and carries the turn's final text (`last_assistant_message`; an identical reply to an earlier turn must not match a stale entry).
  if (typeof input.last_assistant_message === "string") {
    const want = input.last_assistant_message.trim();
    const settled = () => last && last.uuid !== prev?.lastAssistantUuid && (!want || last.text.trim() === want);
    for (let i = 0; i < 40 && !settled(); i++) { await new Promise((r) => setTimeout(r, 50)); ({ last, ttlObserved } = await readTail(input.transcript_path)); }
  }
  if (!last || last.at === null) return PASS;
  let awtDir = null;
  try { if (env.AWT_DIR && statSync(env.AWT_DIR).isDirectory()) awtDir = env.AWT_DIR; } catch {}
  atomicWrite(file, JSON.stringify({
    sessionId: input.session_id ?? null, transcriptPath: input.transcript_path, cwd: input.cwd ?? null, awtDir,
    lastAssistantAt: last.at, lastAssistantUuid: last.uuid, contextTokens: last.contextTokens, model: last.model,
    ttlObserved: ttlObserved ?? num(prev?.ttlObserved), writtenAt: nowMs(env),
  }));
  return PASS;
}

/** True when `awt resume --hook --framed` prints anything within 3 s. */
const awtBrief = (env) => new Promise((done) => {
  try {
    const p = execFile("awt", ["resume", "--hook", "--framed"], { env: { ...env, AWT_NO_BRIEF: "1" }, timeout: 3000, killSignal: "SIGKILL", encoding: "utf8" }, (err, out) => done(!err && String(out).trim() !== ""));
    p.stdin?.end();
  } catch { done(false); }
});

/** R30 */
async function preCompact(input, env, cfg, home) {
  if (!cfg.precompact) return PASS;
  const pendingAt = num(readJson(join(home, "pending", `${safeName(env.PASEO_AGENT_ID)}.json`))?.at);
  const pcicJob = pendingAt !== null && nowMs(env) - pendingAt < 10 * 60 * 1000;
  // R57: remember that this compaction follows a checkpoint, so SessionStart (compact) can end the checkpoint's limits.
  if (pcicJob || (typeof input.transcript_path === "string" && /^\[pcic checkpoint\]/.test(lastUserText(await tailLines(input.transcript_path)) ?? ""))) {
    try { atomicWrite(join(home, "aftercheckpoint", `${safeName(env.PASEO_AGENT_ID)}.json`), JSON.stringify({ at: nowMs(env) })); } catch {}
  }
  let text = null, kind = "";
  if (env.AWT_DIR && (await awtBrief(env))) { text = AWT_NOTE; kind = "awt"; }
  else {
    if (pcicJob) { text = GENERIC_NOTE; kind = "generic"; }
  }
  if (text === null) return PASS;
  if (cfg.precompactExtra) text += "\n" + cfg.precompactExtra;
  record(home, { agent: env.PASEO_AGENT_ID, event: "precompact", reason: kind }, { now: nowMs(env), log: quiet });
  return { code: 0, stdout: text.slice(0, 2000), stderr: "" };
}

const fmtTtl = (s) => (s % 3600 === 0 ? `${s / 3600}h` : s % 60 === 0 ? `${s / 60}m` : `${s}s`);
const fmtIdle = (s) => { const m = Math.floor(s / 60); return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m` : `${m}m`; };
const kfmt = (n) => (n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
// "about", not "~": Paseo renders the block as markdown, and two "~" turn the text between them into strikethrough.
const usd = (n) => `about $${n.toFixed(2)}`;

/** R33. Every figure is computed; at most 600 characters including the card line (R44). Without a known model the dollar figures are left out. */
export function blockMessage({ idleS, ttlS, tokens, model, cfg, prompt, card = null, why = null }) {
  const p = priceFor(model, cfg);
  // R61: with a cause to name, the two long lines are shortened to keep room for it.
  const reason = why ? WHY_TEXT[why] : null;
  const resend = p ? `: ${usd((tokens * p[ttlS <= 300 ? "write5m" : "write1h"]) / 1e6)} (estimate${reason ? "" : "; on a subscription, plan usage"}).` : ".";
  const compact = p ? `${usd((tokens * p.input + 2000 * p.output) / 1e6)} once (estimate), then` : "first, then";
  const head = `pcic: this agent's prompt cache has likely expired (idle ${fmtIdle(idleS)}; cache lasts ${fmtTtl(ttlS)}). Context about ${kfmt(tokens)} tokens.`;
  // R58: Paseo still tells a parent the blocked turn "finished" and quotes this text, so its first line says that nothing did.
  const held = cfg?.ownerActiveHours > 0;
  const byItself = !!(card?.auto || card?.autoCompact);
  const notDone = byItself
    ?"pcic: NOTHING FINISHED. This is not a reply: the message is held and will be sent by pcic."
    : "pcic: NOTHING FINISHED. This is not a reply: the message was held back and has not run.";
  // R58: with the key on, an auto card is sent as it is when a person has written somewhere by then.
  // The client knows a compact card by this line's first words (COMPACT_MARK in shared/cold-card.ts).
  const auto = card?.autoCompact
    ? `pcic is compacting first, then sends your message itself (your setting; after an update this needs a Paseo restart)${held ? " (no compaction if you are active by then)" : ""}. To be asked instead: pcic config coldChoice ask`
    : `pcic is continuing from a checkpoint (your setting): /clear, then your message${held ? " (no /clear if you are active by then)" : ""}. To be asked instead: pcic config coldChoice ask`;
  const lines = byItself
    ? [head, auto]
    : [
      head,
      `Sending now rewrites the whole context${resend}`,
      "- Send the same message again: full context, no second stop.",
      `- Or send /compact ${p ? "first: " : ""}${compact} the context is about ${kfmt(Math.min(tokens, 15000))} tokens.`,
      reason ? "- Or send /clear: start empty." :"- Or send /clear: start empty (the awt brief is added back when AWT_DIR is set).",
    ];
  if (reason) lines.splice(1, 0, reason);
  const tag = card ? "\n" + cardLine(card) : "";
  if (held) lines.unshift(notDone);
  // The card line must survive the 600-character limit. With options, drop option lines from the end to make room;
  // without them the setting line must stay, so the cause goes (the card line still names it).
  if (byItself) {
    if (reason && (lines.join("\n") + tag).length > 600) lines.splice(lines.indexOf(reason), 1);
  } else {
    if (held) while (lines.length > (reason ? 4 : 3) && (lines.join("\n") + tag).length > 600) lines.pop();
    while (reason && lines.length > 3 && (lines.join("\n") + tag).length > 600) lines.pop();
  }
  const base = lines.join("\n");
  const flat = String(prompt ?? "").replace(/\s+/g, " ").trim();
  // The echo (J3.4: the block erases the prompt from the input) is the longest of 60, 40 or 20 characters that still fits.
  for (const n of [60, 40, 20]) if (flat && (base + `\nYour message: "${flat.slice(0, n)}"` + tag).length <= 600) return base + `\nYour message: "${flat.slice(0, n)}"` + tag;
  return (base + tag).slice(0, 600);
}

/** Size in characters of the awt brief a `/clear` would add back, within `ms`; null when unknown. */
const awtBriefChars = (env, ms) => new Promise((done) => {
  if (!env.AWT_DIR) return done(null);
  try {
    const p = execFile("awt", ["resume", "--hook", "--framed"], { env, timeout: ms, killSignal: "SIGKILL", encoding: "utf8" }, (err, out) => done(err || String(out).trim() === "" ? null : String(out).length));
    p.stdin?.end();
  } catch { done(null); }
});

/** R44: the card's estimates. Null figures when the model is unknown (R33). */
async function estimates({ tokens, ttlS, model, cfg, prompt, env }) {
  const p = priceFor(model, cfg);
  if (!p) return { resume: null, compact: null, checkpoint: null };
  const write = p[ttlS <= 300 ? "write5m" : "write1h"];
  const brief = Math.ceil(((await awtBriefChars(env, 600)) ?? 8000) / 4); // unknown brief size: assume 2,000 tokens
  const fresh = cfg.freshContextTokens + (env.AWT_DIR ? brief : 0) + Math.ceil(String(prompt ?? "").length / 4);
  return { resume: (tokens * write) / 1e6, compact: (tokens * p.input + 2000 * p.output) / 1e6, checkpoint: (fresh * write) / 1e6 };
}

/** R31, R32 */
async function guard(input, env, cfg, home) {
  if (!cfg.guard) return PASS;
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  if (/^\s*\//.test(prompt) || prompt.startsWith("[pcic") || !typedTexts(prompt).length) return PASS;
  if (typeof input.transcript_path !== "string" || typeof input.session_id !== "string") return PASS;
  const { last, ttlObserved, boundary } = await readTail(input.transcript_path);
  if (!last || last.at === null || !last.uuid) return PASS;
  const ttlS = Math.min(cfg.ttlSeconds, ttlObserved ?? Infinity);
  const now = nowMs(env);
  if (!(now - last.at > ttlS * 1000)) return PASS;
  if (boundary && boundary.at > last.at) return PASS;
  const tokens = num(last.contextTokens);
  if (tokens === null || tokens < cfg.minContextTokens) return PASS;
  // A person's own message passes also when owner.json could not be written.
  if (ownerActive(home, cfg, now) || (cfg.ownerActiveHours > 0 && fromPerson(prompt))) { record(home, { agent: env.PASEO_AGENT_ID, event: "guard_pass_owner", tokens }, { now, log: quiet }); return PASS; } // R58
  const dir = join(home, "guard"), sid = safeName(input.session_id), marker = join(dir, `${sid}.json`);
  const claim = `${sid}.${safeName(last.uuid)}.claim`;
  const agent = env.PASEO_AGENT_ID;
  const m = readJson(marker);
  if (m?.lastAssistantUuid === last.uuid) {
    // R54: the marker lets a prompt pass only for markerSeconds; an expired one counts as absent, and its claim goes too.
    if (typeof m.at === "number" && now - m.at <= cfg.markerSeconds * 1000) { record(home, { agent, event: "guard_pass_marker" }, { now, log: quiet }); return PASS; }
    rmSync(join(dir, claim), { force: true });
  }
  if (cfg.coldChoice === "resume") { record(home, { agent, event: "guard_pass_setting", choice: "resume" }, { now, log: quiet }); return PASS; } // R48
  if (cfg.coldChoice === "checkpoint" && !(env.AWT_DIR && isDir(env.AWT_DIR))) { record(home, { agent, event: "guard_pass_setting", choice: "resume_no_awt" }, { now, log: quiet }); return PASS; } // R48: no awt record, nothing to continue from
  // The O_EXCL claim decides who blocks, so parallel prompts cannot both block. A lost race passes.
  if (!createExcl(join(dir, claim))) return PASS;
  atomicWrite(marker, JSON.stringify({ lastAssistantUuid: last.uuid, at: now }));
  try { for (const f of readdirSync(dir)) if (f.startsWith(sid + ".") && f.endsWith(".claim") && f !== claim) rmSync(join(dir, f), { force: true }); } catch {}
  record(home, { agent, event: "guard_block", tokens }, { now, log: quiet });
  const idleS = Math.floor((now - last.at) / 1000);
  // R44: the card carries the prompt (mode 0600, never history). A card that cannot be written leaves a plain block (R33).
  let card = null, why = null;
  try { why = whyMissed(home, cfg, agent, last.at, ttlS, now); } catch {} // R61
  try {
    const auto = cfg.coldChoice === "checkpoint"; // a compact card is `autoCompact` instead, so an older plugin only shows it
    const awt =!!env.AWT_DIR && isDir(env.AWT_DIR);
    card = { v: 1, cardId: randomBytes(8).toString("hex"), agentId: agent, sessionId: input.session_id, lastAssistantUuid: last.uuid, prompt, createdAt: now, model: last.model ?? null, tokens, idleMs: idleS * 1000, awt, auto, ...(cfg.coldChoice === "compact" ? { autoCompact: true, then: "compact" } : {}), ...(why ? { why } : {}), est: await estimates({ tokens, ttlS, model: last.model, cfg, prompt, env }) };
    writeCard(home, card);
  } catch { card = null; }
  return { code: 2, stdout: "", stderr: blockMessage({ idleS, ttlS, tokens, model: last.model, cfg, prompt, card, why }) + "\n" };
}

/** R57: after a compaction that followed a pcic checkpoint, say the checkpoint is over. The marker is used once and expires after 10 min. */
async function sessionStart(input, env, _cfg, home) {
  if (input.source !== "compact") return PASS;
  const file = join(home, "aftercheckpoint", `${safeName(env.PASEO_AGENT_ID)}.json`);
  const at = num(readJson(file)?.at);
  rmSync(file, { force: true });
  if (at === null || nowMs(env) - at > 10 * 60 * 1000) return PASS;
  record(home, { agent: env.PASEO_AGENT_ID, event: "after_checkpoint" }, { now: nowMs(env), log: quiet });
  return { code: 0, stdout: AFTER_CHECKPOINT + "\n", stderr: "" };
}

const HANDLERS = { Stop: stop, PreCompact: preCompact, UserPromptSubmit: guard, SessionStart: sessionStart };

/** Returns {code, stdout, stderr}. Never throws. The guard gives up after 1.5 s (R34). */
export async function run(event, input, env = process.env) {
  try {
    const h = HANDLERS[event];
    if (!h || !env.PASEO_AGENT_ID) return PASS;
    const cfg = loadConfig(env);
    if (!cfg.enabled) return PASS;
    // R58: an opted-out agent still shows that the owner is there; written before the guard reads it, so this message counts.
    if (event === "UserPromptSubmit" && cfg.ownerActiveHours > 0 && fromPerson(input?.prompt)) noteOwner(pcicHome(env), nowMs(env));
    if (!hookActive(env)) return PASS;
    const work = h(input && typeof input === "object" ? input : {}, env, cfg, pcicHome(env)).catch(() => PASS);
    if (event !== "UserPromptSubmit") return await work;
    return await Promise.race([work, new Promise((r) => setTimeout(() => r(PASS), 1500).unref())]);
  } catch { return PASS; }
}
