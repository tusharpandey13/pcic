// G12.P7L r2 item 8: the seat's idle turn is a records turn too. A refused idle turn sets the cost latch; a latched seat gets no idle turn.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { SEAT_IDLE_TEXT } from "../server/types.js";
import { MIN, T0, historyOf, rig, writeConfig } from "./harness.js";
import { SEAT_LABELS, fakeTools } from "./fixtures/ens-g12.js";

const ID = "agt_0001";
async function seat() {
  const r = rig({ effects: async () => "none" });
  const tools = fakeTools(join(r.t.dir, "tools"));
  writeConfig(r.t, { staggerSeconds: 0, minContextTokens: 100000, g12: { enabled: true, ens_bin: tools.ens, awt_bin: tools.awt, seeding_dir: join(r.t.dir, "seeding"), alarm_inbox: join(r.t.dir, "alarms.jsonl"), sentinel_db: join(r.t.dir, "sentinel.sqlite") } });
  r.paseo.add(ID, { labels: { ...SEAT_LABELS }, lastUsage: { contextWindowUsedTokens: 120000 } });
  await r.pcic.start(r.paseo);
  return r;
}
const texts = (r: Awaited<ReturnType<typeof seat>>) => r.paseo.sent.map((x) => x.text);
const ev = (r: Awaited<ReturnType<typeof seat>>) => historyOf(r.t).map((h) => (h.reason ? `${h.event}:${h.reason}` : h.event));

test("G12.P7L r2 a refused seat idle turn sets the latch (settled, ok); the cost job then skips on the g12 turn", async () => {
  const r = await seat();
  await r.turn(ID);
  r.clock.set(T0 + 55 * MIN + 1000); await r.sweep(); await r.run();
  assert.equal(texts(r).filter((x) => x === SEAT_IDLE_TEXT).length, 1);
  assert.ok(ev(r).includes("g12_dropped:idle_no_request"), ev(r).join());
  assert.equal(typeof r.pcic.state(ID)!.recordsLatchAt, "number", "the idle turn was this compaction's records turn");
  assert.equal(r.pcic.state(ID)!.recordsLatchRec, "ok");
  await r.sweep(); await r.run(); // the cost job: no second checkpoint turn, then it compacts and the latch clears
  assert.deepEqual(texts(r), [SEAT_IDLE_TEXT, "/compact"]); assert.equal(r.pcic.state(ID)!.recordsLatchAt, null);
  r.cleanup();
});

test("G12.P7L r2 a latched seat gets no second idle turn, and the cost job sends no checkpoint either", async () => {
  const r = await seat();
  await r.turn(ID);
  const now = T0 + 55 * MIN + 1000; r.clock.set(now);
  const a = r.pcic.state(ID)!; a.recordsLatchAt = now - 60_000; a.recordsLatchRec = "ok"; // a records turn one minute ago
  await r.sweep(); await r.run();
  assert.ok(!texts(r).includes(SEAT_IDLE_TEXT), "no seat idle turn");
  assert.equal(texts(r).filter((x) => x.startsWith("[pcic checkpoint]")).length, 0);
  assert.ok(texts(r).includes("/compact")); assert.ok(ev(r).includes("checkpoint_skipped:records_latched"), ev(r).join());
  r.cleanup();
});
