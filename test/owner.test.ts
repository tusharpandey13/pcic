import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MIN, T0, asst, historyOf, hook, idleAgent, readJsonFile, rig, tmp, transcript, writeConfig, type Rig, type Tmp } from "./harness.js";
import { fromPerson, loadConfig } from "../server/common.mjs";
import { writeCard } from "../server/card.mjs";
import { findCard } from "../shared/cold-card.js";

const NOW = T0 + 2 * 3600e3 + 14 * MIN; // 2h14m after the last assistant entry
const HOUR = 3600e3;
const run = (t: Tmp, p: string, prompt: string, extra: Record<string, string> = {}, sid = "sid1") => hook("UserPromptSubmit", { session_id: sid, transcript_path: p, prompt }, { ...t.env, PCIC_NOW: String(NOW), ...extra });
const cold = (t: Tmp) => transcript(t, [asst({ at: T0, tokens: 182000, uuid: "a1" })]);
const marked = (body: string, kind: string) => `${body}\n\n<paseo-message kind="${kind}" message-id="m1" length="${body.length}"/>`;
const AGENT = marked("ZQX-PROMPT the lead needs an answer", "agent-message");
const ownerFile = (t: Tmp) => join(t.home, "owner.json");
/** A person's message reaching some other agent on the host, at `at`. */
const personElsewhere = (t: Tmp, p: string, at: number, extra: Record<string, string> = {}) => run(t, p, "ZQX-PROMPT how is it going?", { PCIC_NOW: String(at), PASEO_AGENT_ID: "agt_0002", ...extra }, "sid2");

test("T59 (R58) only a person's text counts as the owner", () => {
  const yes = ["please continue", "see\n<b>this</b>", "/something", "  /something with words", "/clear-notes", "/compaction",marked("type <paseo-system> here", "user-message"), `${marked("done", "agent-notification")}\n\n${marked("and me", "user-message")}`];
  const no = [
    "", "   ", "[agent] status", "  [agent] status", "[pcic checkpoint] save", "/compact", "  /clear", "/compact keep the plan", "/clear\n","<task-notification>x</task-notification>", "<system-reminder>x</system-reminder>",
    AGENT, marked("Agent a1 finished.", "agent-notification"), marked("tick", "schedule"), marked("the PR changed", "change-request-update"),
    "<paseo-system>\nreport\n</paseo-system>", marked("[agent] note", "user-message"), marked(AGENT, "user-message"), `${AGENT}\n\n${marked("tick", "schedule")}`,
  ];
  for (const p of yes) assert.equal(fromPerson(p), true, JSON.stringify(p));
  for (const p of no) assert.equal(fromPerson(p), false, JSON.stringify(p));
  assert.equal(fromPerson(undefined), false);
});

test("T60 (R58) key missing or 0: the guard and its text are as before and nothing about the owner is written", async () => {
  for (const cfg of [null, { ownerActiveHours: 0 }]) {
    const t = tmp(); if (cfg) writeConfig(t, cfg);
    const r = await run(t, cold(t), "ZQX-PROMPT go");
    assert.equal(r.code, 2); assert.match(r.stderr, /^pcic: this agent's prompt cache has likely expired/); assert.ok(!r.stderr.includes("NOTHING FINISHED"));
    assert.ok(!existsSync(ownerFile(t))); t.cleanup();
  }
});

test("T60 (R58) a person's own cold message is delivered as it is", async () => {
  const t = tmp(); writeConfig(t, { ownerActiveHours: 3 });
  const r = await run(t, cold(t), "ZQX-PROMPT go");
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""]);
  assert.deepEqual(readJsonFile(ownerFile(t)), { at: NOW });
  assert.deepEqual(historyOf(t).map((h) => h.event), ["guard_pass_owner"]);
  assert.ok(!existsSync(join(t.home, "cards"))); t.cleanup();
});

test("T60 (R58) a slash command a person runs is recorded as activity; /clear and /compact are not", async () => {
  for (const [prompt, recorded] of [["/something", true], ["/clear", false], ["/compact", false]] as const) {
    const t = tmp(); writeConfig(t, { ownerActiveHours: 3 });
    assert.equal((await run(t, cold(t), prompt)).code, 0, prompt);
    assert.equal(existsSync(ownerFile(t)), recorded, prompt); t.cleanup();
  }
});

// Still held by the guard (no Paseo marker, R31) and not the owner's (R58): a script's bare `[agent]` text.
const HELD = "[agent] ZQX-PROMPT a script needs an answer";

test("T60 (R58) owner.json cannot be written: a person's own cold message still passes, others are held", async () => {
  const t = tmp(); writeConfig(t, { ownerActiveHours: 3 }); const p = cold(t);
  mkdirSync(ownerFile(t), { recursive: true }); // a directory in its place: the write fails also for root
  const r = await run(t, p, "ZQX-PROMPT go");
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""]);
  assert.deepEqual(historyOf(t).map((h) => h.event), ["guard_pass_owner"]);
  assert.equal((await run(t, p, HELD)).code, 2); t.cleanup();
});
test("T60 (R58) while a person wrote to any agent within the window, messages that are not theirs pass too; after it, they are held", async () => {
  const cases: [string, number, Record<string, string>, number][] = [
    ["one hour ago", NOW - HOUR, {}, 0],
    ["just inside", NOW - 3 * HOUR + MIN, {}, 0],
    ["to an opted-out agent", NOW - HOUR, { PCIC_OFF: "1" }, 0],
    ["just outside", NOW - 3 * HOUR - MIN, {}, 2],
  ];
  for (const [name, at, extra, code] of cases) {
    const t = tmp(); writeConfig(t, { ownerActiveHours: 3 }); const p = cold(t);
    await personElsewhere(t, p, at, extra);
    assert.equal((await run(t, p, HELD)).code, code, name);
    assert.equal(readJsonFile(ownerFile(t)).at, at, `${name}: a message that is not theirs does not move the time`); t.cleanup();
  }
});

test("T61 (R58) a held message says first that nothing finished, keeps its card line and stays within 600 characters", async () => {
  for (const coldChoice of ["ask", "checkpoint"]) {
    const t = tmp(); writeConfig(t, { ownerActiveHours: 3, coldChoice });
    const r = await run(t, cold(t), HELD, { AWT_DIR: t.dir });
    assert.equal(r.code, 2, coldChoice);
    assert.match(r.stderr.split("\n")[0], /^pcic: NOTHING FINISHED\. This is not a reply: /, coldChoice);
    assert.ok(r.stderr.trimEnd().length <= 600, `${coldChoice} ${r.stderr.length}`);
    const card = findCard(r.stderr); assert.ok(card, coldChoice); assert.equal(card!.auto, coldChoice === "checkpoint");
    if (coldChoice === "checkpoint") { assert.match(r.stderr, /the message is held and will be sent by pcic\./); assert.match(r.stderr, /then your message \(no \/clear if you are active by then\)\./); }
    assert.ok(!existsSync(ownerFile(t)), coldChoice); t.cleanup();
  }
});

const DUE = 3300_000;
const active = (r: Rig, at: number) => writeFileSync(join(r.t.home, "owner.json"), JSON.stringify({ at }));
const sent = (r: Rig) => r.paseo.sent.map((s) => s.text);
const goDue = async (r: Rig) => { r.clock.set(T0 + DUE + 1000); await r.sweep(); await r.run(); };

test("T62 (R58) while the owner is active the idle job leaves a context under 200K alone, and still compacts at 200K", async () => {
  const cases: [string, number, number, boolean][] = [
    ["under the hard size", 199999, T0, false],
    ["at the hard size", 200000, T0, true],
    ["owner away", 150000, T0 - 3 * HOUR, true],
  ];
  for (const [name, tokens, at, compacts] of cases) {
    const r = rig({ cfg: { ownerActiveHours: 3 } });
    await idleAgent(r, "agt_1", { lastUsage: { contextWindowUsedTokens: tokens } });
    active(r, at); await goDue(r);
    assert.equal(sent(r).includes("/compact"), compacts, name);
    if (!compacts) { assert.deepEqual(sent(r), [], name); assert.deepEqual(historyOf(r.t).map((h) => h.reason), ["owner_active"], name); }
    r.cleanup();
  }
});

test("T62 (R58) an auto card sends the message without /clear while the owner is active", async () => {
  const r = rig({ cfg: { ownerActiveHours: 3 } });
  await idleAgent(r, "agt_1"); r.paseo.sent.length = 0;
  active(r, r.clock.now());
  writeCard(r.t.home, { v: 1, cardId: "0123456789abcdef", agentId: "agt_1", sessionId: "sid1", lastAssistantUuid: "a1", prompt: AGENT, createdAt: r.clock.now(), model: "claude-opus-4-8", tokens: 182000, idleMs: 8040000, awt: true, auto: true, est: { resume: 1.82, compact: 0.96, checkpoint: 0.22 } });
  await r.pcic.autoScan();
  assert.deepEqual(sent(r), [AGENT]); r.cleanup();
});

test("T62 (R58) the cards/ watcher reads the config again: a key set after the plugin started already stops /clear", async () => {
  const r = rig();
  await idleAgent(r, "agt_1"); r.paseo.sent.length = 0;
  writeConfig(r.t, { ownerActiveHours: 3 }); active(r, r.clock.now());
  const stop = r.pcic.watchCards();
  writeCard(r.t.home, { v: 1, cardId: "0123456789abcdef", agentId: "agt_1", sessionId: "sid1", lastAssistantUuid: "a1", prompt: AGENT, createdAt: r.clock.now(), model: "claude-opus-4-8", tokens: 182000, idleMs: 8040000, awt: true, auto: true, est: { resume: 1.82, compact: 0.96, checkpoint: 0.22 } });
  for (let i = 0; i < 100 && sent(r).length < 1; i++) await new Promise((x) => setTimeout(x, 20));
  stop(); assert.deepEqual(sent(r), [AGENT]); r.cleanup();
});

test("T62 (R58) ownerActiveHours accepts fractions of an hour", () => {
  const t = tmp(); writeConfig(t, { ownerActiveHours: 1.5 }); const w: string[] = [];
  assert.equal(loadConfig(t.env, (m: string) => w.push(m)).ownerActiveHours, 1.5); assert.deepEqual(w, []); t.cleanup();
});
