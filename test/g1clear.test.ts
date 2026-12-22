// G1.CLEAR v1 (CH-20261223-9): loud, retryable g12 refusals (Sentinel alarm inbox) and g12_seed / g12_after measurement.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeSelfRequest } from "../server/lineage.js";
import { MIN, T0, historyOf, rig, writeConfig } from "./harness.js";
import { SEAT_LABELS, SEAT_LINEAGE, SEED, SHOW, fakeTools } from "./fixtures/ens-g12.js";

const ID = "agt_0001";
async function mk(o: { effects?: "none" | "unknown" } = {}) {
  const r = rig({ effects: async () => o.effects ?? "none" });
  const tools = fakeTools(join(r.t.dir, "tools"));
  const alarms = join(r.t.dir, "alarms.jsonl");
  writeConfig(r.t, { staggerSeconds: 0, minContextTokens: 100000, g12: { enabled: true, ens_bin: tools.ens, awt_bin: tools.awt, seeding_dir: join(r.t.dir, "seeding"), alarm_inbox: alarms, sentinel_db: join(r.t.dir, "sentinel.sqlite") } });
  r.paseo.add(ID, { labels: { ...SEAT_LABELS }, lastUsage: { contextWindowUsedTokens: 120000 } });
  await r.pcic.start(r.paseo);
  return { r, tools, alarms, awt: join(r.t.dir, "awt") };
}
type S = Awaited<ReturnType<typeof mk>>;
const alarmsOf = (s: S): any[] => { try { return readFileSync(s.alarms, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ev = (s: S) => historyOf(s.r.t);
const sweep = async (s: S) => { await s.r.sweep(); await s.r.run(); };
function announce(s: S, body = "# h\nbody\n") {
  const f = join(s.awt, "refs", "handoff-1.md"); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, body);
  s.tools.set("refs.json", [{ ts: new Date(s.r.clock.now()).toISOString(), kind: "handoff", title: "handoff", target: f }]);
  writeSelfRequest(s.r.t.home, ID, s.r.clock.now());
  return f;
}

test("G1.CLEAR ens_unavailable alarms the Sentinel inbox once per 6 h bucket and names the fix", async () => {
  const s = await mk();
  s.tools.set("show.json", "not json");
  await s.r.turn(ID); await s.r.turn(ID);
  const a = alarmsOf(s);
  assert.equal(a.length, 1);
  assert.match(a[0].text, /ens_unavailable/); assert.match(a[0].text, /TaskAdded <G>\.SEAT and TaskStarted <G>\.SEAT\/r<n> runner=seat brief=<path in ENS_DIR>/);
  assert.match(a[0].key, new RegExp(`^g12:${SEAT_LINEAGE}:refused:ens_unavailable:\\d+$`));
  s.r.clock.set(s.r.clock.now() + 7 * 60 * MIN); await s.r.turn(ID);
  assert.equal(alarmsOf(s).length, 2);
  assert.notEqual(alarmsOf(s)[0].key, alarmsOf(s)[1].key);
  s.r.cleanup();
});

test("G1.CLEAR idle:effect_unknown alarms the Sentinel inbox with the awt writes fix", async () => {
  const s = await mk({ effects: "unknown" });
  await s.r.turn(ID); s.r.clock.set(T0 + 55 * MIN + 1000); await sweep(s);
  assert.ok(ev(s).some((h) => h.event === "g12_refused" && h.reason === "idle:effect_unknown"), JSON.stringify(ev(s)));
  const a = alarmsOf(s).filter((x) => /idle:effect_unknown/.test(x.text));
  assert.equal(a.length, 1); assert.match(a[0].text, /awt dir\/awt writes unavailable, see CH-20261223-7/);
  s.r.cleanup();
});

test("G1.CLEAR a refusal is not sticky: ens unavailable at the announce turn, ens fixed, the next sweep after 10 min proceeds with no new turn", async () => {
  const s = await mk();
  s.tools.set("show.json", "not json");
  await s.r.turn(ID);
  announce(s);
  await s.r.turn(ID); // the announce turn: compact-me request written, ens still down
  assert.ok(ev(s).some((h) => h.event === "g12_refused" && h.reason === "ens_unavailable"));
  await sweep(s); // too early: still inside the cooldown, ens still down
  assert.equal(s.r.paseo.sent.some((x) => x.text === "/clear"), false);
  s.tools.set("show.json", SHOW({ lineage: SEAT_LINEAGE }));
  await sweep(s); assert.equal(s.r.paseo.sent.some((x) => x.text === "/clear"), false, "inside the 10 min cooldown nothing is retried");
  s.r.clock.set(s.r.clock.now() + 11 * MIN); await sweep(s); await sweep(s);
  assert.ok(s.r.paseo.sent.some((x) => x.text === "/clear"), JSON.stringify(s.r.paseo.sent.map((x) => x.text)));
  assert.ok(s.r.paseo.sent.some((x) => x.text.startsWith(SEED.trimEnd())));
  s.r.cleanup();
});

test("G1.CLEAR measurement: g12_seed {lineage, bytes, tokens_before} and g12_after {tokens_after_first_turn} with the over-80K flag", async () => {
  const s = await mk();
  await s.r.turn(ID);
  announce(s);
  await s.r.turn(ID); await sweep(s);
  const seed = ev(s).find((h) => h.event === "g12_seed");
  assert.ok(seed, JSON.stringify(ev(s))); assert.equal(seed.lineage, SEAT_LINEAGE); assert.ok(seed.bytes > 0); assert.equal(seed.tokens_before, 120000);
  const after = ev(s).find((h) => h.event === "g12_after");
  assert.ok(after, JSON.stringify(ev(s))); assert.equal(after.lineage, SEAT_LINEAGE); assert.equal(after.tokens_after_first_turn, 120000); assert.equal(after.reason, "over_80k");
  assert.equal(existsSync(s.alarms), false);
  s.r.cleanup();
});
