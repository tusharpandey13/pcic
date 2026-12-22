// G12.P7L: one records turn per compaction (the latch), no retry on an honest DONE over an unchanged file, afterWatch survives a reload.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPcic } from "../server/scheduler.js";
import { RECORDS_LATCH_MS, stateRecordsText } from "../server/types.js";
import { MIN, T0, agentPayload, historyOf, idleAgent, rig, type Rig } from "./harness.js";

const ID = "abcdef123456";
const used = (n: number) => ({ lastUsage: { contextWindowUsedTokens: n }, backgroundWork: { count: 0 } });
const texts = (r: Rig) => r.paseo.sent.map((s) => s.text);
const cps = (r: Rig) => texts(r).filter((x) => x.startsWith("[pcic checkpoint]")).length;
const compacts = (r: Rig) => texts(r).filter((x) => x.startsWith("/compact")).length;
const clog = (r: Rig): any[] => { try { return readFileSync(join(r.t.dir, "compactions.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const labels = (sf: string) => ({ "ens.role": "backend", "paseo.parent-agent-id": "agt_p", "pcic.state-file": sf });
const evs = (r: Rig) => historyOf(r.t).filter((h) => h.agent === ID).map((h) => (h.reason ? `${h.event}:${h.reason}` : h.event));
const cfg = { forceCompact: true, forceCooldownTurns: 0, forceCooldownMinutes: 0 };
/** The agent's reply to each records turn, in order. */
function replies(r: Rig, ...answers: string[]) {
  let n = 0; const base = r.paseo.onSend;
  r.paseo.onSend = async (id, text) => { await base(id, text); if (text.startsWith("[pcic checkpoint]")) { const a = answers[n++]; if (a) r.paseo.say(id, "assistant_message", a); } };
}
/** After the first records turn completes the agent becomes busy (its own reply or a queued message): the job's next check aborts. */
function busyAfterRecords(r: Rig) {
  const base = r.paseo.onTurnEnd; let done = false;
  r.paseo.onTurnEnd = async (id, text, res) => { await base(id, text, res); if (!done && text.startsWith("[pcic checkpoint]")) { done = true; r.paseo.agents_.get(id)!.snap.status = "running"; } };
}
const oldFile = (r: Rig) => { const sf = join(r.t.dir, "state.md"); writeFileSync(sf, "old handoff"); utimesSync(sf, 1e9, 1e9); return sf; };

test("G12.P7L abort after checkpoint_ok, then a new job for the same compaction: no second records turn", async () => {
  const r = rig({ cfg }); const sf = oldFile(r);
  busyAfterRecords(r); replies(r, "DONE", "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(cps(r), 1); assert.equal(compacts(r), 0); assert.ok(evs(r).includes("aborted:not_idle"), evs(r).join());
  r.paseo.agents_.get(ID)!.snap.status = "idle"; r.clock.set(T0 + MIN);
  await r.turn(ID, { record: {} }); await r.run();
  assert.equal(cps(r), 1, "no second records turn"); assert.equal(compacts(r), 1);
  assert.ok(evs(r).includes("checkpoint_skipped:records_latched"), evs(r).join());
  r.cleanup();
});

test("G12.P7L the next real compaction asks again: the latch clears on compacted; it also expires after RECORDS_LATCH_MS", async () => {
  const r = rig({ cfg }); const sf = oldFile(r);
  replies(r, "DONE", "DONE", "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(cps(r), 1); assert.equal(compacts(r), 1); assert.equal(r.pcic.state(ID)!.recordsLatchAt, null);
  r.clock.set(T0 + 5 * MIN); await r.turn(ID, { record: {} }); await r.run(); // the next compaction
  assert.equal(cps(r), 2, "asked again"); assert.equal(compacts(r), 2);
  // the bound: a latch from a records turn that never led to a compaction runs out
  const r2 = rig({ cfg }); const sf2 = oldFile(r2);
  busyAfterRecords(r2); replies(r2, "DONE", "DONE");
  await idleAgent(r2, ID, { labels: labels(sf2), ...used(210000) }); await r2.run();
  r2.paseo.agents_.get(ID)!.snap.status = "idle"; r2.clock.set(T0 + RECORDS_LATCH_MS + 5 * MIN);
  await r2.turn(ID, { record: {} }); await r2.run();
  assert.equal(cps(r2), 2, "latch expired"); assert.equal(compacts(r2), 1);
  r.cleanup(); r2.cleanup();
});

test("G12.P7L DONE over an unchanged file: one records turn, no retry, records ok", async () => {
  const r = rig({ cfg }); const sf = oldFile(r); replies(r, "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(cps(r), 1); assert.equal(clog(r)[0].records, "ok"); assert.deepEqual(texts(r)[0], stateRecordsText(sf));
  r.cleanup();
});

test("G12.P7L a reply that is not DONE still gets its one retry, then stale", async () => {
  const r = rig({ cfg }); const sf = oldFile(r); replies(r, "records failed: disk", "records failed: disk");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(cps(r), 2); assert.equal(clog(r)[0].records, "stale");
  r.cleanup();
});

test("G12.P7L afterWatch and the latch survive a reload between the compaction and the turn end", async () => {
  const r = rig({ cfg }); const sf = oldFile(r); replies(r, "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(compacts(r), 1); assert.equal(r.pcic.state(ID)!.afterWatch, true);
  const p2 = createPcic({ env: r.t.env, now: r.clock.now, timer: r.clock.timer, log: () => {} }); await p2.start(r.paseo);
  assert.equal(p2.state(ID)!.afterWatch, true, "rebuilt from the saved state");
  r.paseo.agents_.get(ID)!.snap.lastUsage = { contextWindowUsedTokens: 14000 };
  await (p2.hooks as any)["agent.turn.after"]({ agent: agentPayload(ID), turnId: "t-after", outcome: { kind: "completed" } }, r.ctx);
  const after = clog(r).find((l) => l.kind === "after"); assert.ok(after, "the after line was written by the reloaded plugin"); assert.equal(after.after_tokens, 14000);
  assert.equal(p2.state(ID)!.afterWatch, false);
  p2.cleanup(); r.cleanup();
});

test("G12.P7L the latch itself is saved: a reload after checkpoint_ok and an abort still skips the records turn", async () => {
  const r = rig({ cfg }); const sf = oldFile(r);
  busyAfterRecords(r); replies(r, "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(cps(r), 1);
  const p2 = createPcic({ env: r.t.env, now: r.clock.now, timer: r.clock.timer, log: () => {} }); await p2.start(r.paseo);
  assert.equal(typeof p2.state(ID)!.recordsLatchAt, "number", "rebuilt from the saved state");
  const before = cps(r); r.paseo.agents_.get(ID)!.snap.status = "idle"; r.clock.set(T0 + MIN);
  await (p2.hooks as any)["agent.turn.after"]({ agent: agentPayload(ID), turnId: "t-x", outcome: { kind: "completed" } }, r.ctx);
  await p2.idle(); assert.equal(cps(r), before, "the reloaded plugin sends no second records turn");
  p2.cleanup(); r.cleanup();
});
