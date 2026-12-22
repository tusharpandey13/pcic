// G1.CLEAR v1 (CH-20261223-9): loud g12 refusals, 32 KiB seed cap with the over-cap cut, g12_seed / g12_after measurement.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { G12_DEFAULTS } from "../server/lineage.js";
import { writeSelfRequest } from "../server/lineage.js";
import type { Snap } from "../server/send.js";
import { MIN, historyOf, rig, writeConfig } from "./harness.js";
import { SEAT_LABELS, SEAT_LINEAGE, SEED, fakeTools } from "./fixtures/ens-g12.js";

const ID = "agt_0001", PARENT = "agt_parent";
const SEAT_WITH_PARENT = { ...SEAT_LABELS, "paseo.parent-agent-id": PARENT };

async function mk(o: { labels?: Record<string, string>; snap?: Partial<Snap> } = {}) {
  const r = rig({ effects: async () => "none" });
  const tools = fakeTools(join(r.t.dir, "tools"));
  writeConfig(r.t, { staggerSeconds: 0, minContextTokens: 100000, g12: { enabled: true, ens_bin: tools.ens, awt_bin: tools.awt, seeding_dir: join(r.t.dir, "seeding"), alarm_inbox: join(r.t.dir, "alarms.jsonl"), sentinel_db: join(r.t.dir, "sentinel.sqlite") } });
  r.paseo.add(PARENT, {});
  r.paseo.add(ID, { labels: o.labels ?? { ...SEAT_WITH_PARENT }, lastUsage: { contextWindowUsedTokens: 120000 }, ...o.snap });
  await r.pcic.start(r.paseo);
  return { r, tools, awt: join(r.t.dir, "awt") };
}
const toParent = (s: Awaited<ReturnType<typeof mk>>) => s.r.paseo.sent.filter((x) => x.id === PARENT).map((x) => x.text);
const ev = (s: Awaited<ReturnType<typeof mk>>) => historyOf(s.r.t);

test("G1.CLEAR refusal alarm: ens_unavailable goes to the parent once per 6 h with the fix, again after 6 h", async () => {
  const s = await mk();
  s.tools.set("show.json", "not json");
  await s.r.turn(ID); await s.r.turn(ID);
  assert.equal(toParent(s).length, 1);
  assert.match(toParent(s)[0], /ens_unavailable/); assert.match(toParent(s)[0], /TaskAdded <G>\.SEAT and TaskStarted <G>\.SEAT\/r<n> runner=seat brief=<path in ENS_DIR>/);
  assert.match(String(s.r.paseo.sent.find((x) => x.id === PARENT)?.opts?.messageId), /^pcic-g12refuse-/);
  s.r.clock.set(s.r.clock.now() + 5 * 60 * MIN); await s.r.turn(ID); assert.equal(toParent(s).length, 1);
  s.r.clock.set(s.r.clock.now() + 2 * 60 * MIN); await s.r.turn(ID); assert.equal(toParent(s).length, 2);
  s.r.cleanup();
});

test("G1.CLEAR refusal alarm: a seat without a parent label sends nobody anything", async () => {
  const s = await mk({ labels: { ...SEAT_LABELS } });
  s.tools.set("show.json", "not json");
  await s.r.turn(ID);
  assert.deepEqual(toParent(s), []);
  s.r.cleanup();
});

test("G1.CLEAR refusal alarm: effect_unknown names the awt writes fix", async () => {
  const r = rig({ effects: async () => "unknown" });
  const tools = fakeTools(join(r.t.dir, "tools"));
  writeConfig(r.t, { staggerSeconds: 0, minContextTokens: 100000, g12: { enabled: true, ens_bin: tools.ens, awt_bin: tools.awt, seeding_dir: join(r.t.dir, "seeding"), alarm_inbox: join(r.t.dir, "alarms.jsonl"), sentinel_db: join(r.t.dir, "sentinel.sqlite") } });
  r.paseo.add(PARENT, {}); r.paseo.add(ID, { labels: { ...SEAT_WITH_PARENT }, lastUsage: { contextWindowUsedTokens: 120000 } });
  await r.pcic.start(r.paseo);
  await r.turn(ID);
  const f = join(r.t.dir, "awt", "refs", "h.md"); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, "HANDOFF\n");
  tools.set("refs.json", [{ ts: new Date(r.clock.now()).toISOString(), kind: "handoff", title: "handoff", target: f }]);
  writeSelfRequest(r.t.home, ID, r.clock.now());
  await r.turn(ID); await r.sweep(); await r.run();
  const got = r.paseo.sent.filter((x) => x.id === PARENT).map((x) => x.text).filter((x) => /effect_unknown/.test(x));
  assert.ok(got.length >= 1 && /awt dir\/awt writes unavailable, see CH-20261223-7/.test(got[0]), JSON.stringify(r.paseo.sent.map((x) => x.text)));
  r.cleanup();
});

test("G1.CLEAR seed cap default is 32 KiB", () => { assert.equal(G12_DEFAULTS.seed_cap_bytes, 32 * 1024); });

async function clearOnce(s: Awaited<ReturnType<typeof mk>>, handoffBody: string) {
  await s.r.turn(ID);
  const f = join(s.awt, "refs", "handoff-1.md"); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, handoffBody);
  s.tools.set("refs.json", [{ ts: new Date(s.r.clock.now()).toISOString(), kind: "handoff", title: "handoff", target: f }]);
  writeSelfRequest(s.r.t.home, ID, s.r.clock.now());
  await s.r.turn(ID); await s.r.sweep(); await s.r.run();
  return f;
}

test("G1.CLEAR over the cap, a seat's handoff is cut to its newest section and the clear still happens; the cut file starts with [handoff cut: <path>]", async () => {
  const s = await mk();
  s.tools.set("seed.txt", SEED + "x".repeat(40 * 1024)); // over 32 KiB
  s.tools.set("seed.cut", SEED + "short");
  const f = await clearOnce(s, "# old\nold stuff\n## newest\nNEWEST BODY\n");
  const cut = readFileSync(join(s.r.t.dir, "seeding", "G3.SEAT_r1-1.handoff-cut.md"), "utf8");
  assert.ok(cut.startsWith(`[handoff cut: ${f}]\n`)); assert.match(cut, /NEWEST BODY/); assert.doesNotMatch(cut, /old stuff/);
  assert.ok(s.r.paseo.sent.some((x) => x.text === "/clear"));
  s.r.cleanup();
});

test("G1.CLEAR still over the cap after the cut: no clear (fail safe)", async () => {
  const s = await mk();
  s.tools.set("seed.txt", SEED + "x".repeat(40 * 1024)); s.tools.set("seed.cut", SEED + "y".repeat(40 * 1024));
  await clearOnce(s, "# a\n## b\nbody\n");
  assert.equal(s.r.paseo.sent.some((x) => x.text === "/clear"), false);
  s.r.cleanup();
});

test("G1.CLEAR measurement: g12_seed {lineage, bytes, tokens_before} and g12_after {tokens_after} with the over-80K flag", async () => {
  const s = await mk();
  await clearOnce(s, "# h\nbody\n");
  const seed = ev(s).find((h) => h.event === "g12_seed");
  assert.ok(seed, JSON.stringify(ev(s))); assert.equal(seed.lineage, SEAT_LINEAGE); assert.ok(seed.bytes > 0); assert.equal(seed.tokens_before, 120000);
  const after = ev(s).find((h) => h.event === "g12_after");
  assert.ok(after, JSON.stringify(ev(s))); assert.equal(after.lineage, SEAT_LINEAGE); assert.equal(after.tokens_after, 120000); assert.equal(after.reason, "over_80k");
  s.r.cleanup();
});
