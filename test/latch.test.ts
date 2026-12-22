// G12.P7L: one records turn per compaction (the latch), no retry on an honest DONE over an unchanged file, afterWatch survives a reload.
// r2: the latch speaks only for the work before the records turn (5 min, cleared by an outside turn after 3 min), is set only for a settled
// result, is cleared by any compaction (also a transcript boundary pcic did not see), and a latched skip logs its records value.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPcic } from "../server/scheduler.js";
import { RECORDS_GRACE_MS, RECORDS_LATCH_MS, stateRecordsText } from "../server/types.js";
import { MIN, T0, agentPayload, boundary, historyOf, idleAgent, rig, type Rig } from "./harness.js";

const ID = "abcdef123456";
const used = (n: number) => ({ lastUsage: { contextWindowUsedTokens: n }, backgroundWork: { count: 0 } });
const texts = (r: Rig) => r.paseo.sent.map((s) => s.text);
const cps = (r: Rig) => texts(r).filter((x) => x.startsWith("[pcic checkpoint]")).length;
const compacts = (r: Rig) => texts(r).filter((x) => x.startsWith("/compact")).length;
const clog = (r: Rig): any[] => { try { return readFileSync(join(r.t.dir, "compactions.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const labels = (sf: string) => ({ "ens.role": "backend", "paseo.parent-agent-id": "agt_p", "pcic.state-file": sf });
const evs = (r: Rig) => historyOf(r.t).filter((h) => h.agent === ID).map((h) => (h.reason ? `${h.event}:${h.reason}` : h.event));
const cfg = { forceCompact: true, forceCooldownTurns: 0, forceCooldownMinutes: 0 };
/** The idle sweep path (130K is under the soft line): a job starts on the sweep 60 s after the last turn. */
const icfg = { forceCompact: false, idleSeconds: 60 };
const S = (r: Rig, sec: number) => r.clock.set(T0 + sec * 1000);
const sweepAt = async (r: Rig, sec: number) => { S(r, sec); await r.sweep(); await r.run(); };
const idleNow = (r: Rig) => { r.paseo.agents_.get(ID)!.snap.status = "idle"; };
/** The agent's reply to each records turn, in order. */
function replies(r: Rig, ...answers: string[]) {
  let n = 0; const base = r.paseo.onSend;
  r.paseo.onSend = async (id, text) => { await base(id, text); if (text.startsWith("[pcic checkpoint]")) { const a = answers[n++]; if (a) r.paseo.say(id, "assistant_message", a); } };
}
/** After the nth records turn completes the agent becomes busy (its own reply or a queued message): the job's next check aborts. */
function busyAfterRecords(r: Rig, nth = 1) {
  const base = r.paseo.onTurnEnd; let k = 0;
  r.paseo.onTurnEnd = async (id, text, res) => { await base(id, text, res); if (text.startsWith("[pcic checkpoint]") && ++k === nth) r.paseo.agents_.get(id)!.snap.status = "running"; };
}
const oldFile = (r: Rig) => { const sf = join(r.t.dir, "state.md"); writeFileSync(sf, "old handoff"); utimesSync(sf, 1e9, 1e9); return sf; };
const reload = (r: Rig) => { r.pcic.cleanup(); return createPcic({ env: r.t.env, now: r.clock.now, timer: r.clock.timer, log: () => {} }); };
/** A queued message from another agent (how it reaches the timeline): its turn does not clear the latch unless it starts more than 20 s after it. */
const AGENT = `<paseo-message kind="agent-message" message-id="m1" source-agent-id="a1" length="5"/>\nqueued`;
const agentTurn = (r: Rig) => r.turn(ID, { record: {}, text: AGENT });

test("cost-R66 G12.P7L abort after checkpoint_ok, then a new job within 70 s (the 22-Dec shape): one records turn, the skip logs latched-ok", async () => {
  const r = rig({ cfg }); const sf = oldFile(r);
  busyAfterRecords(r); replies(r, "DONE", "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(cps(r), 1); assert.equal(compacts(r), 0); assert.ok(evs(r).includes("aborted:not_idle"), evs(r).join());
  idleNow(r); S(r, 10); // the queued agent message that aborted the job starts 10 s after the latch; its turn ends and a new job starts
  await agentTurn(r); await r.run();
  assert.equal(cps(r), 1, "no second records turn"); assert.equal(compacts(r), 1);
  assert.ok(evs(r).includes("checkpoint_skipped:records_latched"), evs(r).join());
  assert.equal(clog(r)[0].records, "latched-ok", "a latched skip is not 'no state file'");
  r.cleanup();
});

test("G12.P7L the next real compaction asks again: the latch clears on compacted", async () => {
  const r = rig({ cfg }); const sf = oldFile(r);
  replies(r, "DONE", "DONE", "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(cps(r), 1); assert.equal(compacts(r), 1); assert.equal(r.pcic.state(ID)!.recordsLatchAt, null);
  S(r, 300); await r.turn(ID, { record: {} }); await r.run(); // the next compaction
  assert.equal(cps(r), 2, "asked again"); assert.equal(compacts(r), 2);
  r.cleanup();
});

test("G12.P7L r2 a forced compaction 10 min after a records turn asks again (the latch covers only the work before it)", async () => {
  assert.equal(RECORDS_LATCH_MS, 5 * MIN); assert.equal(RECORDS_GRACE_MS, 20_000);
  const r = rig({ cfg }); const sf = oldFile(r);
  busyAfterRecords(r); replies(r, "DONE", "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  idleNow(r); S(r, 600);
  await r.turn(ID, { record: {} }); await r.run();
  assert.equal(cps(r), 2, "asked again"); assert.equal(compacts(r), 1); assert.ok(!evs(r).includes("checkpoint_skipped:records_latched"));
  r.cleanup();
});

test("G12.P7L r2 the bound alone: an idle job 5 min + 1 s after the records turn asks again; 2 min after it, it skips", async () => {
  for (const [at, want] of [[61 + 300 + 1, 2], [61 + 100, 1]] as const) {
    const r = rig({ cfg: icfg }); const sf = oldFile(r);
    busyAfterRecords(r); replies(r, "DONE", "DONE");
    await idleAgent(r, ID, { labels: labels(sf), ...used(130000) });
    await sweepAt(r, 61); assert.equal(cps(r), 1); assert.equal(compacts(r), 0);
    idleNow(r); S(r, 70); await agentTurn(r); // starts 9 s after the latch: inside the grace, this turn does not clear it
    assert.equal(typeof r.pcic.state(ID)!.recordsLatchAt, "number");
    await sweepAt(r, at);
    assert.equal(cps(r), want, `at ${at}`); assert.equal(compacts(r), 1);
    r.cleanup();
  }
});

test("G12.AGG r1 (A) an outside turn that STARTS more than 20 s after the records turn clears the latch; one inside 20 s does not", async () => {
  const r = rig({ cfg: icfg }); const sf = oldFile(r);
  busyAfterRecords(r); replies(r, "DONE", "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(130000) });
  await sweepAt(r, 61); assert.equal(cps(r), 1);
  idleNow(r); S(r, 61 + 10); await agentTurn(r);
  assert.equal(typeof r.pcic.state(ID)!.recordsLatchAt, "number", "started 10 s after the latch: kept");
  S(r, 61 + 100); await agentTurn(r); // starts 100 s after the latch, inside the old 3-min grace and the 5-min bound: only the new 20 s rule can clear it
  assert.equal(r.pcic.state(ID)!.recordsLatchAt, null, "cleared by the outside turn");
  assert.equal(JSON.parse(readFileSync(join(r.t.home, "agents", `${ID}.json`), "utf8")).recordsLatchAt, null, "and saved");
  await sweepAt(r, 61 + 100 + 61); // 161 s after the latch, still under 300
  assert.equal(cps(r), 2, "asked again"); assert.equal(compacts(r), 1);
  r.cleanup();
});

test("G12.AGG r1 (A) an owner-sourced turn clears the latch at once, even 5 s after it; a queued agent message 5 s after it does not", async () => {
  for (const [text, kept] of [[undefined, false], [AGENT, true]] as const) {
    const r = rig({ cfg: icfg }); const sf = oldFile(r);
    busyAfterRecords(r); replies(r, "DONE", "DONE");
    await idleAgent(r, ID, { labels: labels(sf), ...used(130000) });
    await sweepAt(r, 61); assert.equal(cps(r), 1);
    idleNow(r); S(r, 66); await r.turn(ID, { record: {}, ...(text ? { text } : {}) });
    assert.equal(typeof r.pcic.state(ID)!.recordsLatchAt === "number", kept, kept ? "agent message: kept" : "owner: cleared");
    r.cleanup();
  }
});

test("G12.AGG r1 (A) the reply \"[agent] DONE\" is a DONE: one records turn, no retry, also over an unchanged file and across an abort", async () => {
  const r = rig({ cfg }); const sf = oldFile(r); replies(r, "[agent] DONE", "[agent] DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(cps(r), 1, "no second records turn"); assert.equal(compacts(r), 1); assert.equal(clog(r)[0].records, "ok-unchanged");
  r.cleanup();
  const f = rig({ cfg }); const sf2 = oldFile(f);
  busyAfterRecords(f); replies(f, "[agent]  DONE", "DONE");
  await idleAgent(f, ID, { labels: labels(sf2), ...used(210000) }); await f.run();
  assert.equal(cps(f), 1); assert.equal(typeof f.pcic.state(ID)!.recordsLatchAt, "number", "settled by the \"[agent] DONE\": latched");
  idleNow(f); S(f, 10); await agentTurn(f); await f.run();
  assert.equal(cps(f), 1, "still one records turn for this compaction"); assert.equal(compacts(f), 1);
  f.cleanup();
});

test("G12.P7L DONE over an unchanged file: one records turn, no retry; the old file is logged ok-unchanged, a fresh one ok", async () => {
  const r = rig({ cfg }); const sf = oldFile(r); replies(r, "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(cps(r), 1); assert.equal(clog(r)[0].records, "ok-unchanged"); assert.deepEqual(texts(r)[0], stateRecordsText(sf));
  const f = rig({ cfg }); const sf2 = join(f.t.dir, "state.md"); writeFileSync(sf2, "written just before"); replies(f, "DONE");
  await idleAgent(f, ID, { labels: labels(sf2), ...used(210000) }); await f.run();
  assert.equal(cps(f), 1); assert.equal(clog(f)[0].records, "ok");
  r.cleanup(); f.cleanup();
});

test("G12.P7L a reply that is not DONE still gets its one retry, then stale", async () => {
  const r = rig({ cfg }); const sf = oldFile(r); replies(r, "records failed: disk", "records failed: disk");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(cps(r), 2); assert.equal(clog(r)[0].records, "stale");
  r.cleanup();
});

test("G12.P7L r2 a non-DONE reply, then an abort before the retry: no latch, the next job asks again", async () => {
  const r = rig({ cfg: icfg }); const sf = oldFile(r);
  busyAfterRecords(r); replies(r, "records failed: disk", "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(130000) });
  await sweepAt(r, 61);
  assert.equal(cps(r), 1); assert.equal(compacts(r), 0); assert.ok(evs(r).includes("aborted:not_idle"), evs(r).join());
  assert.equal(r.pcic.state(ID)!.recordsLatchAt, null, "unsettled: no latch");
  idleNow(r); S(r, 90); await r.turn(ID, { record: {} });
  await sweepAt(r, 151);
  assert.equal(cps(r), 2, "asked again"); assert.equal(compacts(r), 1); assert.ok(!evs(r).includes("checkpoint_skipped:records_latched"));
  assert.equal(clog(r)[0].records, "ok-unchanged"); // DONE over the old file
  r.cleanup();
});

test("G12.P7L r2 two non-DONE replies (stale) then an abort: latched with its result, the skip logs latched-stale", async () => {
  const r = rig({ cfg: icfg }); const sf = oldFile(r);
  busyAfterRecords(r, 2); replies(r, "records failed: disk", "records failed: disk");
  await idleAgent(r, ID, { labels: labels(sf), ...used(130000) });
  await sweepAt(r, 61);
  assert.equal(cps(r), 2); assert.equal(compacts(r), 0);
  assert.equal(r.pcic.state(ID)!.recordsLatchRec, "stale"); assert.equal(typeof r.pcic.state(ID)!.recordsLatchAt, "number");
  idleNow(r); S(r, 70); await agentTurn(r);
  await sweepAt(r, 131);
  assert.equal(cps(r), 2, "no third records turn"); assert.equal(compacts(r), 1);
  assert.equal(clog(r)[0].records, "latched-stale");
  r.cleanup();
});

test("G12.P7L r2 a compact boundary newer than the latch (Claude's own auto-compact mid-turn) clears it", async () => {
  const r = rig({ cfg: icfg }); const sf = oldFile(r);
  busyAfterRecords(r); replies(r, "DONE", "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(130000) });
  await sweepAt(r, 61); assert.equal(cps(r), 1);
  appendFileSync(join(r.t.dir, `${ID}.jsonl`), boundary(T0 + 65_000) + "\n"); // a compaction pcic did not run
  idleNow(r); S(r, 70); await agentTurn(r);
  assert.equal(typeof r.pcic.state(ID)!.recordsLatchAt, "number", "pcic itself saw nothing");
  await sweepAt(r, 131);
  assert.equal(cps(r), 2, "asked again"); assert.ok(!evs(r).includes("checkpoint_skipped:records_latched"));
  assert.equal(compacts(r), 1);
  r.cleanup();
});

test("G12.P7L r2 a compaction between a reload and the turn end: the reloaded plugin reads the boundary and asks again", async () => {
  const r = rig({ cfg: icfg }); const sf = oldFile(r);
  busyAfterRecords(r); replies(r, "DONE", "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(130000) });
  await sweepAt(r, 61); assert.equal(cps(r), 1);
  const p2 = reload(r); await p2.start(r.paseo);
  assert.equal(typeof p2.state(ID)!.recordsLatchAt, "number", "the latch was saved");
  appendFileSync(join(r.t.dir, `${ID}.jsonl`), boundary(T0 + 65_000) + "\n");
  idleNow(r); S(r, 70);
  await (p2.hooks as any)["agent.turn.after"]({ agent: agentPayload(ID), turnId: "t-x", outcome: { kind: "completed" } }, r.ctx);
  S(r, 131); await p2.sweep(); await p2.idle();
  assert.equal(cps(r), 2, "the reloaded plugin asked again"); assert.equal(compacts(r), 1);
  p2.cleanup(); r.cleanup();
});

test("G12.P7L the idle sweep path: a latch from an aborted job skips the records turn of the next idle job, which compacts", async () => {
  const r = rig({ cfg: icfg }); const sf = oldFile(r);
  busyAfterRecords(r); replies(r, "DONE", "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(130000) });
  await sweepAt(r, 61); assert.equal(cps(r), 1); assert.equal(compacts(r), 0);
  idleNow(r); S(r, 70); await agentTurn(r);
  await sweepAt(r, 131);
  assert.equal(cps(r), 1); assert.equal(compacts(r), 1); assert.ok(evs(r).includes("checkpoint_skipped:records_latched"), evs(r).join());
  assert.equal(clog(r)[0].trigger, "idle"); assert.equal(clog(r)[0].records, "latched-ok");
  r.cleanup();
});

test("G12.P7L the awt checkpoint path (no state file) sets the latch too, and a latched idle job sends no second checkpoint", async () => {
  const r = rig({ cfg: icfg });
  busyAfterRecords(r);
  await idleAgent(r, ID, { ...used(130000) });
  await sweepAt(r, 61); assert.equal(cps(r), 1); assert.equal(compacts(r), 0);
  assert.equal(typeof r.pcic.state(ID)!.recordsLatchAt, "number", "set after the awt checkpoint");
  idleNow(r); S(r, 70); await agentTurn(r);
  await sweepAt(r, 131);
  assert.equal(cps(r), 1, "no second checkpoint"); assert.equal(compacts(r), 1); assert.ok(evs(r).includes("checkpoint_skipped:records_latched"), evs(r).join());
  assert.equal(clog(r)[0].records, undefined, "no state file: no records value, as before");
  r.cleanup();
});

test("G12.P7L a manual drop in context size (the owner's /compact) clears the latch", async () => {
  const r = rig({ cfg: icfg }); const sf = oldFile(r);
  busyAfterRecords(r); replies(r, "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(130000) });
  await sweepAt(r, 61); assert.equal(typeof r.pcic.state(ID)!.recordsLatchAt, "number");
  idleNow(r); r.paseo.agents_.get(ID)!.snap.lastUsage = { contextWindowUsedTokens: 40000 }; S(r, 70);
  await agentTurn(r); // 9 s after the latch, a queued agent message: the 20 s rule does not clear it, the drop does
  assert.equal(r.pcic.state(ID)!.recordsLatchAt, null); assert.equal(r.pcic.state(ID)!.recordsLatchRec, null);
  assert.equal(clog(r).find((l) => l.trigger === "manual")?.after_tokens, 40000);
  r.cleanup();
});

test("G12.P7L afterWatch and the latch survive a reload between the compaction and the turn end", async () => {
  const r = rig({ cfg }); const sf = oldFile(r); replies(r, "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(compacts(r), 1); assert.equal(r.pcic.state(ID)!.afterWatch, true);
  const p2 = reload(r); await p2.start(r.paseo);
  assert.equal(p2.state(ID)!.afterWatch, true, "rebuilt from the saved state");
  r.paseo.agents_.get(ID)!.snap.lastUsage = { contextWindowUsedTokens: 14000 };
  await (p2.hooks as any)["agent.turn.after"]({ agent: agentPayload(ID), turnId: "t-after", outcome: { kind: "completed" } }, r.ctx);
  const after = clog(r).find((l) => l.kind === "after"); assert.ok(after, "the after line was written by the reloaded plugin"); assert.equal(after.after_tokens, 14000);
  assert.equal(p2.state(ID)!.afterWatch, false);
  p2.cleanup(); r.cleanup();
});

test("G12.P7L the latch itself is saved: a reload after checkpoint_ok and an abort still skips the records turn, and the plugin compacts", async () => {
  const r = rig({ cfg }); const sf = oldFile(r);
  busyAfterRecords(r); replies(r, "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(cps(r), 1); assert.equal(compacts(r), 0);
  const p2 = reload(r); await p2.start(r.paseo);
  assert.equal(typeof p2.state(ID)!.recordsLatchAt, "number", "rebuilt from the saved state");
  const before = cps(r); idleNow(r); S(r, 10);
  await (p2.hooks as any)["agent.turn.after"]({ agent: agentPayload(ID), turnId: "t-x", outcome: { kind: "completed" } }, r.ctx);
  await p2.idle();
  assert.equal(cps(r), before, "the reloaded plugin sends no second records turn"); assert.equal(compacts(r), 1, "one new compaction");
  assert.ok(evs(r).includes("checkpoint_skipped:records_latched"), evs(r).join());
  p2.cleanup(); r.cleanup();
});

test("G12.P7L r2 agents/<id>.json older than 7 days is pruned at start, a fresh one stays", async () => {
  const r = rig({ cfg }); const dir = join(r.t.home, "agents"); mkdirSync(dir, { recursive: true });
  const old = join(dir, "gone0000.json"), oldTmp = join(dir, "gone0000.json.tmp"), fresh = join(dir, "kept0000.json");
  for (const f of [old, oldTmp, fresh]) writeFileSync(f, "{}");
  for (const f of [old, oldTmp]) utimesSync(f, 1e9, 1e9);
  const p = reload(r); await p.start(r.paseo);
  assert.equal(existsSync(old), false); assert.equal(existsSync(oldTmp), false); assert.equal(existsSync(fresh), true);
  p.cleanup(); r.cleanup();
});
