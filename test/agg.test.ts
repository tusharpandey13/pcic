// G12.AGG r1 (B): aggressive compaction for enrolled seats, as config: g12.seat_idle_seconds, g12.seat_min_tokens (and g12.seat_tokens).
// They apply only to an enrolled seat with G12 on; with the keys unset, or g12.enabled false, behaviour is the same as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { G12_SEAT_NOTICE, SEAT_IDLE_TEXT } from "../server/types.js";
import type { Snap } from "../server/send.js";
import { T0, historyOf, rig, writeConfig, type Rig } from "./harness.js";
import { SEAT_LABELS, fakeTools } from "./fixtures/ens-g12.js";

const ID = "agt_0001";
const COORD = { "ens.role": "backend", "paseo.parent-agent-id": "agt_p" };
interface S { r: Rig; cfgOf: (g12?: Record<string, unknown>) => unknown; write: (g12?: Record<string, unknown>, enabled?: boolean) => void }

async function mkRig(tokens: number, o: { g12?: Record<string, unknown>; labels?: Record<string, string>; enabled?: boolean; snap?: Partial<Snap> } = {}): Promise<S> {
  const r = rig({ effects: async () => "none" });
  const tools = fakeTools(join(r.t.dir, "tools"));
  const base = { ens_bin: tools.ens, awt_bin: tools.awt, seeding_dir: join(r.t.dir, "seeding"), alarm_inbox: join(r.t.dir, "alarms.jsonl"), sentinel_db: join(r.t.dir, "sentinel.sqlite") };
  const cfgOf = (g12: Record<string, unknown> = {}, enabled = true) => ({ staggerSeconds: 0, minContextTokens: 100000, g12: { enabled, ...base, ...g12 } });
  const write = (g12?: Record<string, unknown>, enabled?: boolean) => writeConfig(r.t, cfgOf(g12, enabled));
  write(o.g12, o.enabled);
  r.paseo.add(ID, { labels: o.labels ?? { ...SEAT_LABELS }, lastUsage: { contextWindowUsedTokens: tokens }, ...o.snap });
  await r.pcic.start(r.paseo);
  await r.turn(ID);
  return { r, cfgOf, write };
}
const texts = (s: S) => s.r.paseo.sent.map((x) => x.text);
const idleTurns = (s: S) => texts(s).filter((x) => x === SEAT_IDLE_TEXT).length;
const at = async (s: S, sec: number) => { s.r.clock.set(T0 + sec * 1000); await s.r.sweep(); await s.r.run(); };
const ev = (s: S) => historyOf(s.r.t).map((h) => (h.reason ? `${h.event}:${h.reason}` : h.event));
const KEYS = { seat_idle_seconds: 600, seat_min_tokens: 60000 };

test("G12.AGG r1 (B) a seat idle 600 s at 70K gets its idle turn; at 50K it is left alone (below the floor)", async () => {
  const hit = await mkRig(70000, { g12: KEYS });
  await at(hit, 601);
  assert.equal(idleTurns(hit), 1, "70K >= 60K floor and idle 601 s >= 600: the idle turn runs");
  hit.r.cleanup();
  const low = await mkRig(50000, { g12: KEYS });
  await at(low, 601);
  assert.deepEqual(texts(low), [], "50K < 60K: nothing sent");
  await at(low, 55 * 60 + 1); assert.deepEqual(texts(low), [], "still nothing at 55 min: 50K is under the old 100K floor too");
  low.r.cleanup();
});

test("G12.AGG r1 (B) a seat just before 600 s is not touched", async () => {
  const s = await mkRig(70000, { g12: KEYS });
  await at(s, 599); assert.deepEqual(texts(s), []);
  await at(s, 601); assert.equal(idleTurns(s), 1);
  s.r.cleanup();
});

test("G12.AGG r1 (B) a non-seat (coordinator) with the same numbers is unchanged: nothing at 600 s, and the idle job runs only at 55 min and 100K", async () => {
  const s = await mkRig(70000, { g12: KEYS, labels: COORD });
  await at(s, 601); assert.deepEqual(texts(s), []);
  await at(s, 55 * 60 + 1); assert.deepEqual(texts(s), [], "70K is under its 100K floor");
  s.r.cleanup();
  const t = await mkRig(120000, { g12: KEYS, labels: COORD });
  await at(t, 601); assert.deepEqual(texts(t), [], "not due before 55 min");
  await at(t, 55 * 60 + 1); assert.ok(texts(t).some((x) => x.startsWith("/compact")), "due at 55 min: as before");
  assert.equal(idleTurns(t), 0, "a non-seat never gets the seat idle turn");
  t.r.cleanup();
});

test("G12.AGG r1 (B) keys unset: a seat behaves as before (nothing at 600 s, the idle turn at 55 min and 120K, nothing at 70K); g12.enabled false is the kill switch", async () => {
  const a = await mkRig(120000);
  await at(a, 601); assert.deepEqual(texts(a), [], "default null: not due at 600 s");
  await at(a, 55 * 60 + 1); assert.equal(idleTurns(a), 1);
  a.r.cleanup();
  const b = await mkRig(70000);
  await at(b, 55 * 60 + 1); assert.deepEqual(texts(b), [], "70K under the 100K floor");
  b.r.cleanup();
  const off = await mkRig(70000, { g12: KEYS, enabled: false });
  await at(off, 601); assert.deepEqual(texts(off), [], "g12.enabled false: the keys do nothing");
  off.r.cleanup();
});

test("G12.AGG r1 (B) bad values are ignored (null): a string or 0 seconds leaves today's behaviour", async () => {
  const s = await mkRig(120000, { g12: { seat_idle_seconds: "600", seat_min_tokens: -5 } });
  await at(s, 601); assert.deepEqual(texts(s), []);
  s.r.cleanup();
  const z = await mkRig(120000, { g12: { seat_idle_seconds: 0 } });
  await at(z, 601); assert.deepEqual(texts(z), []);
  z.r.cleanup();
});

test("G12.AGG r1 (B) a config change is picked up without a plugin reload, in both directions", async () => {
  const s = await mkRig(70000);
  await at(s, 601); assert.deepEqual(texts(s), [], "keys unset");
  s.write(KEYS); // the same plugin instance: the next sweep reloads config.json
  await at(s, 602); assert.equal(idleTurns(s), 1, "keys set: due now, 70K over the 60K floor");
  s.r.cleanup();
  const t = await mkRig(70000, { g12: KEYS });
  t.write({}); // keys removed again before the idle time is reached
  await at(t, 601); assert.deepEqual(texts(t), [], "the unset keys apply at once");
  t.r.cleanup();
});

test("G12.AGG r1 (B) seat_tokens 150000 is the seats' G12 line (notice at 150K); pcic's own 220K line and the non-seat 200K line are untouched", async () => {
  const s = await mkRig(160000, { g12: { seat_tokens: 150000 } });
  await s.r.turn(ID); await s.r.run();
  assert.ok(texts(s).includes(G12_SEAT_NOTICE.replace("{why}", "context 150K").replace("{hard}", "220K")), texts(s).join("|"));
  s.r.paseo.agents_.get(ID)!.snap.lastUsage = { contextWindowUsedTokens: 210000 }; await s.r.turn(ID); await s.r.run();
  assert.ok(!texts(s).some((x) => x.startsWith("/compact")), "no /compact under 220K");
  s.r.paseo.agents_.get(ID)!.snap.lastUsage = { contextWindowUsedTokens: 225000 }; await s.r.turn(ID); await s.r.run();
  assert.ok(texts(s).some((x) => x.startsWith("/compact")), "the 220K backstop is unchanged");
  assert.ok(ev(s).length > 0);
  s.r.cleanup();
  const c = await mkRig(120000, { g12: { seat_tokens: 150000 }, labels: COORD });
  await c.r.turn(ID); await c.r.run();
  assert.deepEqual(texts(c), [], "a non-seat gets no seat notice and no seat line");
  c.r.cleanup();
});

test("G12.AGG r1 (B) the 5-min records latch and the seat keys: an idle seat turn at 600 s followed by nothing sends no second records turn", async () => {
  const s = await mkRig(70000, { g12: KEYS });
  await at(s, 601); assert.equal(idleTurns(s), 1);
  await at(s, 602); await at(s, 603);
  assert.equal(texts(s).filter((x) => x.startsWith("[pcic checkpoint]")).length, 1, "one records turn (the seat idle turn) while nothing changes");
  s.r.cleanup();
});
