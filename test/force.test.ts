// cost-R58..cost-R63: coordinators are compacted by role (L3), by size at a turn end (L1), and on request before a planned restart (L2).
// cost-R58 role rule and worker skip: the "L3 a backend" and "L3 a worker" tests. cost-R59 background work: "L3 background work" and "L1 background work holds".
// cost-R60 soft and hard lines: "L1 soft line", "L1 hard line", "L1 below the soft line", "L1 guards", "L1 a new turn". cost-R61 records first, keep list, cooldown: "L1 soft line", "L1 cooldown", "L1 config defaults".
// cost-R62 compact-coordinators: the two "L2" tests. cost-R63 compactions.log: "L1 compactions.log", "L3 the idle compaction is logged", "L1 an unwritable".
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, KEEP_LIST } from "../server/common.mjs";
import { CHECKPOINT_TEXT, RECORDS_TEXT } from "../server/types.js";
import { MIN, T0, cli, historyOf, idleAgent, rig, tmp, type Rig } from "./harness.js";

const PARENT = { "paseo.parent-agent-id": "agt_p" };
const BACKEND = { "ens.role": "backend", ...PARENT };
const OBSERVER = { "ens-observe.role": "backend", ...PARENT };
const WORKER = { "ens.task": "G1.T1/r1", ...PARENT };
const DUE = 3300_000;
const sentOf = (r: Rig) => r.paseo.sent as { id: string; text: string; opts?: Record<string, unknown> }[]; // a helper, so an earlier deepEqual(sent, []) does not narrow the type to never
const texts = (r: Rig) => r.paseo.sent.map((s) => s.text);
const used = (n: number, bg = 0) => ({ lastUsage: { contextWindowUsedTokens: n }, backgroundWork: { count: bg } });
const clog = (r: Rig): any[] => { try { return readFileSync(join(r.t.dir, "compactions.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const goDue = async (r: Rig) => { r.clock.set(T0 + DUE + 1000); await r.sweep(); await r.run(); };
const KEEP = `/compact ${KEEP_LIST}`;

// ---- L3: the role rule ---------------------------------------------------------------------------
test("L3 a backend (role label plus a parent label) is compacted after 55 minutes idle; a parent label alone still skips; includeSubagents unchanged", async () => {
  const r = rig({ cfg: { forceCompact: false } });
  await idleAgent(r, "be", { labels: BACKEND, ...used(120000) });
  await idleAgent(r, "ob", { labels: OBSERVER, ...used(120000) });
  await idleAgent(r, "sub", { labels: PARENT, ...used(120000) });
  await goDue(r);
  const sent = (id: string) => r.paseo.sent.filter((s) => s.id === id).map((s) => s.text);
  assert.deepEqual(sent("be"), [CHECKPOINT_TEXT, "/compact"]);
  assert.deepEqual(sent("ob"), [CHECKPOINT_TEXT, "/compact"]);
  assert.deepEqual(sent("sub"), []);
  assert.ok(historyOf(r.t).some((h) => h.agent === "sub" && h.reason === "subagent"));
  const c = historyOf(r.t).find((h) => h.agent === "be" && h.event === "compacted"); assert.equal(c.trigger, "idle"); assert.equal(c.bg, 0);
  r.cleanup();
});
test("L3 a worker (ens.task or role worker) is never compacted, with or without a parent", async () => {
  const r = rig({ cfg: { forceCompact: true } });
  await idleAgent(r, "w1", { labels: WORKER, ...used(250000) });
  await idleAgent(r, "w2", { labels: { "ens.role": "worker" }, ...used(250000) });
  await idleAgent(r, "w3", { labels: { "ens.task": "G1.T1/r1" }, ...used(250000) });
  await goDue(r);
  assert.deepEqual(r.paseo.sent, []);
  assert.ok(historyOf(r.t).filter((h) => h.reason === "worker").length >= 3);
  r.cleanup();
});
test("L3 background work does not stop an idle compaction of a coordinator, and is logged; a plain agent still waits", async () => {
  const r = rig({ cfg: { forceCompact: false } });
  await idleAgent(r, "be", { labels: BACKEND, ...used(120000, 2) });
  await idleAgent(r, "plain", { ...used(120000, 2) });
  await goDue(r);
  assert.deepEqual(r.paseo.sent.filter((s) => s.id === "be").map((s) => s.text), [CHECKPOINT_TEXT, "/compact"]);
  assert.deepEqual(r.paseo.sent.filter((s) => s.id === "plain"), []);
  assert.equal(historyOf(r.t).find((h) => h.agent === "be" && h.event === "compacted").bg, 2);
  assert.equal(clog(r).find((l) => l.agent === "be").background, 2);
  r.cleanup();
});
test("L3 a short idle never compacts a warm coordinator", async () => {
  const r = rig({ cfg: { forceCompact: false } });
  await idleAgent(r, "be", { labels: BACKEND, ...used(120000) });
  r.clock.set(T0 + 30 * MIN); await r.sweep(); await r.run(); assert.deepEqual(r.paseo.sent, []);
  r.cleanup();
});

// ---- L1: soft and hard lines ---------------------------------------------------------------------
test("L1 soft line: nothing at the turn end, the compaction runs after a quiet stretch; records first, then /compact with the keep list", async () => {
  const r = rig();
  await idleAgent(r, "be", { labels: BACKEND, ...used(160000) });
  assert.deepEqual(r.paseo.sent, []);
  await r.clock.advance(30_000); await r.sweep(); await r.run(); assert.deepEqual(r.paseo.sent, [], "inside the boundary wait");
  await r.clock.advance(31_000); await r.sweep(); await r.run();
  assert.deepEqual(texts(r), [RECORDS_TEXT, KEEP]);
  assert.equal(sentOf(r)[0].opts?.sourceAgentId, undefined);
  const ev = historyOf(r.t).filter((h) => h.agent === "be").map((h) => h.reason ? `${h.event}:${h.reason}` : h.event); assert.deepEqual(ev, ["checkpoint_ok", "compacted"]);
  const h = historyOf(r.t).find((x) => x.event === "compacted"); assert.equal(h.trigger, "soft");
  r.cleanup();
});
test("L1 hard line: compacts at the turn end without waiting for a boundary", async () => {
  const r = rig();
  await idleAgent(r, "be", { labels: BACKEND, ...used(210000) }); await r.run();
  assert.deepEqual(texts(r), [RECORDS_TEXT, KEEP]);
  assert.equal(historyOf(r.t).find((x) => x.event === "compacted").trigger, "hard");
  r.cleanup();
});
test("L1 below the soft line nothing is forced; a coordinator by children, but not a plain agent, is forced", async () => {
  const r = rig();
  await idleAgent(r, "be", { labels: BACKEND, ...used(149000) });
  await idleAgent(r, "plain", { ...used(260000) });
  await r.run(); await r.clock.advance(120_000); await r.sweep(); await r.run(); assert.deepEqual(r.paseo.sent, []);
  r.paseo.add("top", { ...used(260000) });
  await idleAgent(r, "kid", { labels: { "paseo.parent-agent-id": "top" }, ...used(50000) });
  await r.turn("top"); await r.run();
  assert.equal(sentOf(r).filter((s) => s.id === "top").length, 2, "top has a child, so it is a coordinator");
  assert.equal(sentOf(r).filter((s) => s.id === "plain").length, 0);
  r.cleanup();
});
test("L1 guards: a pending permission or a running turn holds both lines until it clears; a worker is skipped; forceCompact false disables it", async () => {
  const r = rig();
  await idleAgent(r, "be", { labels: BACKEND, ...used(210000), pendingPermissions: [{ id: "p" }] } as any);
  const s = r.paseo.agents_.get("be")!.snap;
  await r.run(); assert.deepEqual(r.paseo.sent, [], "permission pending");
  s.pendingPermissions = []; s.status = "running"; await r.sweep(); await r.run(); assert.deepEqual(r.paseo.sent, [], "turn running");
  s.status = "idle"; await r.sweep(); await r.run(); assert.deepEqual(texts(r), [RECORDS_TEXT, KEEP]);
  r.cleanup();
  const r2 = rig({ cfg: { forceCompact: false } });
  await idleAgent(r2, "be", { labels: BACKEND, ...used(300000) }); await r2.run(); await r2.clock.advance(120_000); await r2.sweep(); await r2.run(); assert.deepEqual(r2.paseo.sent, []); r2.cleanup();
});
test("L1 background work holds the soft line but not the hard line", async () => {
  const r = rig();
  await idleAgent(r, "soft", { labels: BACKEND, ...used(170000, 3) });
  await idleAgent(r, "hard", { labels: BACKEND, ...used(230000, 3) });
  await r.run(); await r.clock.advance(120_000); await r.sweep(); await r.run();
  assert.deepEqual(r.paseo.sent.filter((s) => s.id === "soft"), []);
  assert.deepEqual(r.paseo.sent.filter((s) => s.id === "hard").map((s) => s.text), [RECORDS_TEXT, KEEP]);
  assert.equal(historyOf(r.t).find((h) => h.agent === "hard" && h.event === "compacted").bg, 3);
  // the background jobs finish: the soft line goes ahead
  r.paseo.agents_.get("soft")!.snap.backgroundWork = { count: 0 }; await r.sweep(); await r.run();
  assert.deepEqual(r.paseo.sent.filter((s) => s.id === "soft").map((s) => s.text), [RECORDS_TEXT, KEEP]);
  r.cleanup();
});
test("L1 a new turn during the boundary wait cancels the soft compaction", async () => {
  const r = rig();
  await idleAgent(r, "be", { labels: BACKEND, ...used(170000) });
  await r.clock.advance(40_000); r.paseo.agents_.get("be")!.snap.lastUsage = { contextWindowUsedTokens: 120000 }; await r.turn("be");
  await r.clock.advance(90_000); await r.sweep(); await r.run(); assert.deepEqual(r.paseo.sent, []);
  r.cleanup();
});
test("L1 cooldown: no second forced compaction before 20 turns and 30 minutes; allowed after both", async () => {
  const r = rig();
  await idleAgent(r, "be", { labels: BACKEND, ...used(210000) }); await r.run(); assert.equal(r.paseo.sent.length, 2);
  r.paseo.agents_.get("be")!.snap.lastUsage = { contextWindowUsedTokens: 220000 };
  await r.turn("be"); await r.run(); assert.equal(r.paseo.sent.length, 2, "one turn later");
  for (let i = 0; i < 21; i++) await r.turn("be");
  await r.run(); assert.equal(r.paseo.sent.length, 2, "20 turns but not 30 minutes");
  assert.equal(historyOf(r.t).filter((h) => h.reason === "cooldown").length, 1, "noted once");
  await r.clock.advance(31 * MIN); await r.turn("be"); await r.run(); assert.equal(r.paseo.sent.length, 4);
  r.cleanup();
});

// ---- the observer log -----------------------------------------------------------------------------
test("L1 compactions.log: one line per compaction with before tokens and trigger, then an after line at the next turn end", async () => {
  const r = rig();
  await idleAgent(r, "be", { labels: BACKEND, ...used(210000, 1) }); await r.run();
  const first = clog(r); assert.equal(first.length, 1);
  assert.equal(first[0].agent, "be"); assert.equal(first[0].before_tokens, 210000); assert.equal(first[0].after_tokens, null); assert.equal(first[0].trigger, "hard"); assert.match(first[0].ts, /^2026-/); assert.equal(first[0].background, 1);
  assert.ok(r.logs.some((l) => /compaction trigger=hard before=210000/.test(l)));
  r.paseo.agents_.get("be")!.snap.lastUsage = { contextWindowUsedTokens: 61000 };
  await r.turn("be");
  const all = clog(r); assert.equal(all.length, 2);
  assert.equal(all[1].kind, "after"); assert.equal(all[1].after_tokens, 61000); assert.equal(all[1].agent, "be");
  await r.turn("be"); assert.equal(clog(r).length, 2, "the after line is written once");
  r.cleanup();
});
test("L3 the idle compaction is logged with trigger idle; an unexplained drop of 40 percent is logged as manual", async () => {
  const r = rig({ cfg: { forceCompact: false } });
  await idleAgent(r, "be", { labels: BACKEND, ...used(130000) }); await goDue(r);
  assert.equal(clog(r)[0].trigger, "idle"); assert.equal(clog(r)[0].before_tokens, 130000);
  const r2 = rig({ cfg: { forceCompact: false } });
  await idleAgent(r2, "be", { labels: BACKEND, ...used(130000) });
  r2.paseo.agents_.get("be")!.snap.lastUsage = { contextWindowUsedTokens: 40000 }; await r2.turn("be");
  assert.deepEqual(clog(r2).map((l) => [l.trigger, l.before_tokens, l.after_tokens]), [["manual", 130000, 40000]]);
  r.cleanup(); r2.cleanup();
});
test("L1 an unwritable compactions log never breaks the compaction", async () => {
  const r = rig({ env: { PCIC_COMPACTIONS_LOG: "/nonexistent-dir/x/compactions.log" } });
  await idleAgent(r, "be", { labels: BACKEND, ...used(210000) }); await r.run();
  assert.deepEqual(texts(r), [RECORDS_TEXT, KEEP]); assert.ok(r.logs.some((l) => /compactions log write failed/.test(l)));
  r.cleanup();
});

// ---- config ---------------------------------------------------------------------------------------
test("L1 config defaults and the keep list text", () => {
  const t = tmp(); const c = loadConfig(t.env);
  assert.equal(c.softTokens, 150000); assert.equal(c.hardTokens, 200000); assert.equal(c.minContextTokens, 100000); assert.equal(c.idleSeconds, 3300);
  assert.equal(c.forceCompact, true); assert.equal(c.forceCooldownTurns, 20); assert.equal(c.forceCooldownMinutes, 30); assert.equal(c.boundarySeconds, 60);
  assert.match(c.compactionsLog, /sentinel\/shared\/compactions\.log$/);
  for (const part of ["who I am: role, parent, owner, current top goal", "open work: each agent I own with its id, task and expected result", "each open watch, expect, Sentinel or schedule id", "open questions to the owner with their ids, and promises", "decisions taken since the last record", "paths of my state files", "Drop: tool output, file contents, message bodies already acted on, finished threads"]) assert.ok(c.keepList.includes(part), part);
  assert.match(RECORDS_TEXT, /^\[pcic checkpoint\]/); assert.match(RECORDS_TEXT, /ledger, notes, result or state files/);
  t.cleanup();
});

// ---- L2: compact-coordinators ---------------------------------------------------------------------
test("L2 compactCoordinators compacts idle coordinators over the floor and reports the rest", async () => {
  const r = rig({ cfg: { forceCompact: false } });
  await idleAgent(r, "be", { labels: BACKEND, ...used(130000, 2) });
  await idleAgent(r, "small", { labels: BACKEND, ...used(60000) });
  await idleAgent(r, "w", { labels: WORKER, ...used(130000) });
  await idleAgent(r, "plain", { ...used(130000) });
  const res = await r.pcic.compactCoordinators(r.paseo);
  assert.deepEqual(res.compacted, ["be"]); assert.deepEqual(res.skipped, [{ id: "small", reason: "small" }]);
  assert.ok(r.paseo.sent.every((s) => s.id === "be")); assert.deepEqual(texts(r), [RECORDS_TEXT, KEEP]);
  assert.equal(clog(r)[0].trigger, "manual");
  r.cleanup();
});
test("L2 the CLI leaves a request that the next sweep takes; --wait prints the answer", async () => {
  const r = rig({ cfg: { forceCompact: false } });
  await idleAgent(r, "be", { labels: BACKEND, ...used(130000) });
  const out = await cli(["compact-coordinators"], r.t.env); assert.equal(out.code, 0); assert.match(out.stdout, /^requested: .*compact-coordinators\.[a-z0-9]+\.json/);
  const dir = join(r.t.home, "requests"); assert.equal(readdirSync(dir).length, 1);
  await r.sweep(); await r.run();
  const done = readdirSync(dir).find((n) => n.endsWith(".done.json"))!; assert.ok(done);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, done), "utf8")).compacted, ["be"]);
  assert.deepEqual(texts(r).slice(-2), [RECORDS_TEXT, KEEP]);
  const bad = await cli(["compact-coordinators", "--wait", "x"], r.t.env); assert.equal(bad.code, 2);
  const wait = cli(["compact-coordinators", "--wait", "5"], r.t.env);
  await new Promise((x) => setTimeout(x, 1500)); const reqs = readdirSync(dir).filter((n) => /^compact-coordinators\.[a-z0-9]+\.json$/.test(n)); assert.equal(reqs.length, 1);
  writeFileSync(join(dir, reqs[0].replace(/\.json$/, ".done.json")), JSON.stringify({ compacted: [], skipped: [] }));
  const w = await wait; assert.equal(w.code, 0); assert.match(w.stdout, /"compacted":\[\]/);
  r.cleanup();
});
void existsSync; void mkdirSync;
