// cost-R64, cost-R65: the state file. A compaction is preceded by a records turn whose write is proven by the file's mtime, and followed by one nudge that names the file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KEEP_LIST } from "../server/common.mjs";
import { RECORDS_TEXT, nudgeText, stateRecordsText } from "../server/types.js";
import { T0, historyOf, idleAgent, rig, type Rig } from "./harness.js";

const ID = "abcdef123456";
const used = (n: number, bg = 0) => ({ lastUsage: { contextWindowUsedTokens: n }, backgroundWork: { count: bg } });
const texts = (r: Rig) => r.paseo.sent.map((s) => s.text);
const clog = (r: Rig): any[] => { try { return readFileSync(join(r.t.dir, "compactions.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
/** A state file whose mtime is in the past; with `write`, the records turn rewrites it and replies DONE (the agent doing what it was asked). */
function stateFile(r: Rig, name: string, write: boolean): string {
  const sf = join(r.t.dir, name);
  writeFileSync(sf, "old"); utimesSync(sf, 1e9, 1e9);
  if (write) { const base = r.paseo.onSend; r.paseo.onSend = async (id, text) => { const rec = text.startsWith("[pcic checkpoint]") && text.includes("write your open items to"); if (rec) writeFileSync(sf, "OPEN ITEMS: top goal G1; agent w1 task T1; watch exp-7; promise to the owner Q3"); await base(id, text); if (rec) r.paseo.say(id, "assistant_message", "DONE"); }; }
  return sf;
}
/** cost-R64 r3: the agent's reply to each records turn, in order (missing = no reply). */
function replies(r: Rig, ...answers: string[]) {
  let n = 0; const base = r.paseo.onSend;
  r.paseo.onSend = async (id, text) => { await base(id, text); if (text.startsWith("[pcic checkpoint]")) { const a = answers[n++]; if (a) r.paseo.say(id, "assistant_message", a); } };
}
const cps = (r: Rig) => texts(r).filter((x) => x.startsWith("[pcic checkpoint]")).length;
const labels = (sf: string) => ({ "ens.role": "backend", "paseo.parent-agent-id": "agt_p", "pcic.state-file": sf });

test("cost-R64 records first: the records turn names the file, then /compact with the keep list and the path, then the nudge; mtime moved means ok", async () => {
  const r = rig(); const sf = stateFile(r, "state.md", true);
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000, 1) }); await r.run();
  assert.deepEqual(texts(r), [stateRecordsText(sf), `/compact ${KEEP_LIST} State file: ${sf}`, nudgeText(sf)]);
  assert.match(stateRecordsText(sf), /write your open items to .* now: who you are and your top goal; your agents and tasks with expected results; your watch, expect and schedule ids; promises and open owner questions; decisions since your last record with their paths/);
  assert.match(stateRecordsText(sf), /^\[pcic checkpoint\]/); assert.match(stateRecordsText(sf), /Then reply DONE/);
  const first = clog(r)[0]; assert.equal(first.state, "file"); assert.equal(first.records, "ok"); assert.equal(first.trigger, "hard"); assert.equal(first.after_tokens, null);
  r.cleanup();
});
test("cost-R64 the mtime did not move: one retry, then compact anyway and log records stale", async () => {
  const r = rig(); const sf = stateFile(r, "state.md", false);
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.deepEqual(texts(r), [stateRecordsText(sf), stateRecordsText(sf), `/compact ${KEEP_LIST} State file: ${sf}`, nudgeText(sf)]);
  assert.equal(clog(r)[0].records, "stale");
  assert.equal(historyOf(r.t).find((h) => h.event === "compacted").trigger, "hard");
  r.cleanup();
});
test("cost-R64 a stale write on the first try, a good one on the retry: compacts with records ok after two records turns", async () => {
  const r = rig(); const sf = stateFile(r, "state.md", false);
  let n = 0; const base = r.paseo.onSend;
  r.paseo.onSend = async (id, text) => { const second = text.startsWith("[pcic checkpoint]") && ++n === 2; if (second) writeFileSync(sf, "late write"); await base(id, text); if (second) r.paseo.say(id, "assistant_message", "DONE"); };
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.deepEqual(texts(r), [stateRecordsText(sf), stateRecordsText(sf), `/compact ${KEEP_LIST} State file: ${sf}`, nudgeText(sf)]);
  assert.equal(clog(r)[0].records, "ok");
  r.cleanup();
});
test("cost-R65 the nudge names the file and is logged on the after line at the next turn end", async () => {
  const r = rig(); const sf = stateFile(r, "state.md", true);
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  r.paseo.agents_.get(ID)!.snap.lastUsage = { contextWindowUsedTokens: 14000 }; await r.turn(ID);
  const after = clog(r).find((l) => l.kind === "after"); assert.equal(after.after_tokens, 14000); assert.equal(after.nudge, nudgeText(sf)); assert.ok(after.nudge.startsWith("[agent] ")); assert.ok(after.nudge.includes(sf));
  r.cleanup();
});
test("cost-R65 a dropped /compact message: the instruction is lost, yet the nudge names the file and the file holds the open items", async () => {
  const r = rig(); const sf = stateFile(r, "state.md", true); r.paseo.dropCompactInstruction = true;
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.deepEqual(texts(r), [stateRecordsText(sf), "/compact", nudgeText(sf)], "the compact text arrived bare");
  const kept = readFileSync(sf, "utf8"); // what the agent re-reads on the nudge
  for (const item of ["top goal G1", "agent w1 task T1", "watch exp-7", "promise to the owner Q3"]) assert.ok(kept.includes(item), item);
  assert.ok(texts(r)[2].includes(sf));
  r.cleanup();
});
test("cost-R64 the label overrides the config template; the template applies to coordinators only; {agentId} and {agentShort} are filled", async () => {
  const r = rig({ cfg: { forceCompact: false, stateFile: "/state/{agentShort}/{agentId}.md", maxConcurrent: 5 } });
  await idleAgent(r, ID, { labels: { "ens.role": "backend", "paseo.parent-agent-id": "agt_p" }, ...used(130000) });
  await idleAgent(r, "ffff0000aaaa", { labels: { "ens.role": "backend", "paseo.parent-agent-id": "agt_p", "pcic.state-file": "/mine/x.md" }, ...used(130000) });
  await idleAgent(r, "plain0000000", { ...used(130000) });
  r.clock.set(T0 + 3300_000 + 1000); await r.sweep(); await r.run();
  const sent = (id: string) => r.paseo.sent.filter((s) => s.id === id).map((s) => s.text);
  assert.equal(sent(ID)[0], stateRecordsText(`/state/abcdef12/${ID}.md`));
  assert.equal(sent("ffff0000aaaa")[0], stateRecordsText("/mine/x.md"));
  assert.ok(sent("plain0000000")[0].startsWith("[pcic checkpoint] Maintenance turn from the pcic tool") && !sent("plain0000000")[0].includes("/state/"), "no state file for a plain agent");
  r.cleanup();
});
test("cost-R64 an idle compaction of an agent with a state file uses the records turn, the instruction with the path, and the nudge", async () => {
  const r = rig({ cfg: { forceCompact: false } }); const sf = stateFile(r, "state.md", true);
  await idleAgent(r, ID, { labels: labels(sf), ...used(130000) });
  r.clock.set(T0 + 3300_000 + 1000); await r.sweep(); await r.run();
  assert.deepEqual(texts(r), [stateRecordsText(sf), `/compact ${KEEP_LIST} State file: ${sf}`, nudgeText(sf)]);
  assert.equal(clog(r)[0].trigger, "idle"); assert.equal(clog(r)[0].records, "ok");
  r.cleanup();
});
// ---- cost-R64 r3: the retry is skipped only on DONE + a file at least as new as the agent's last work --------------
test("cost-R64 DONE and a fresh file (written before the records turn, after the last work): no retry, exactly one checkpoint, records ok", async () => {
  const r = rig(); const sf = join(r.t.dir, "state.md"); writeFileSync(sf, "OPEN ITEMS written just before the request"); // mtime now; the agent's last work is at T0
  replies(r, "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.deepEqual(texts(r), [stateRecordsText(sf), `/compact ${KEEP_LIST} State file: ${sf}`, nudgeText(sf)]);
  assert.equal(cps(r), 1); assert.equal(clog(r)[0].records, "ok");
  r.cleanup();
});
test("cost-R64 G12.P7L DONE over an unchanged (old) file: an honest 'nothing new', one records turn, no retry", async () => {
  const r = rig(); const sf = stateFile(r, "state.md", false);
  replies(r, "DONE", "DONE");
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(cps(r), 1); assert.equal(clog(r)[0].records, "ok-unchanged"); // r2: logged apart from a written file, no retry
  r.cleanup();
});
test("cost-R64 no DONE (the file was written): one retry, then stale; at most two checkpoints", async () => {
  const r = rig(); const sf = join(r.t.dir, "state.md"); writeFileSync(sf, "old"); utimesSync(sf, 1e9, 1e9);
  const base = r.paseo.onSend; r.paseo.onSend = async (id, text) => { if (text.startsWith("[pcic checkpoint]")) writeFileSync(sf, "written, but no DONE"); await base(id, text); r.paseo.say(id, "assistant_message", "records failed: disk"); };
  await idleAgent(r, ID, { labels: labels(sf), ...used(210000) }); await r.run();
  assert.equal(cps(r), 2); assert.equal(clog(r)[0].records, "stale");
  r.cleanup();
});
test("cost-R64 one compaction gives exactly one checkpoint send on each path: hard, soft, idle coordinator (state file), idle plain (awt)", async () => {
  const hard = rig(); const sf1 = stateFile(hard, "s1.md", true);
  await idleAgent(hard, ID, { labels: labels(sf1), ...used(210000) }); await hard.run();
  assert.equal(cps(hard), 1, "hard"); hard.cleanup();
  const soft = rig(); const sf2 = stateFile(soft, "s2.md", true);
  await idleAgent(soft, ID, { labels: labels(sf2), ...used(160000) }); soft.clock.set(T0 + 61_000); await soft.sweep(); await soft.run();
  assert.equal(cps(soft), 1, "soft"); assert.ok(texts(soft).some((x) => x.startsWith("/compact")), "soft compacted"); soft.cleanup();
  const idle = rig({ cfg: { forceCompact: false } }); const sf3 = stateFile(idle, "s3.md", true);
  await idleAgent(idle, ID, { labels: labels(sf3), ...used(130000) }); idle.clock.set(T0 + 3300_000 + 1000); await idle.sweep(); await idle.run();
  assert.equal(cps(idle), 1, "idle coordinator"); idle.cleanup();
  const plain = rig();
  await idleAgent(plain, "plain0000000", used(130000)); plain.clock.set(T0 + 3300_000 + 1000); await plain.sweep(); await plain.run();
  assert.equal(cps(plain), 1, "idle plain"); assert.ok(texts(plain).some((x) => x.startsWith("/compact"))); plain.cleanup();
});
test("cost-R64 no state file known: as before, state none in the log, no nudge", async () => {
  const r = rig();
  await idleAgent(r, ID, { labels: { "ens.role": "backend", "paseo.parent-agent-id": "agt_p" }, ...used(210000) }); await r.run();
  assert.deepEqual(texts(r), [RECORDS_TEXT, `/compact ${KEEP_LIST}`]);
  const first = clog(r)[0]; assert.equal(first.state, "none"); assert.equal(first.records, undefined);
  r.cleanup();
});
