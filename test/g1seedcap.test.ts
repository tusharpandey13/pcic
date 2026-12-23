// G1.SEEDCAP: a seed over 32 KiB is alarmed (seed_too_big) and cut with a [cut: ...] line; an empty seed is alarmed (seed_empty) and refuses the clear.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { G12_DEFAULTS, cutSeed, writeSelfRequest } from "../server/lineage.js";
import { historyOf, rig, writeConfig } from "./harness.js";
import { SEAT_LABELS, SEAT_LINEAGE, fakeTools } from "./fixtures/ens-g12.js";

const ID = "agt_0001";
async function mk() {
  const r = rig({ effects: async () => "none" });
  const tools = fakeTools(join(r.t.dir, "tools"));
  const alarms = join(r.t.dir, "alarms.jsonl");
  writeConfig(r.t, { staggerSeconds: 0, minContextTokens: 100000, g12: { enabled: true, ens_bin: tools.ens, awt_bin: tools.awt, seeding_dir: join(r.t.dir, "seeding"), alarm_inbox: alarms, sentinel_db: join(r.t.dir, "sentinel.sqlite") } });
  r.paseo.add(ID, { labels: { ...SEAT_LABELS }, lastUsage: { contextWindowUsedTokens: 120000 } });
  await r.pcic.start(r.paseo);
  return { r, tools, alarms, awt: join(r.t.dir, "awt") };
}
type S = Awaited<ReturnType<typeof mk>>;
const alarmsOf = (s: S): any[] => { try { return readFileSync(s.alarms, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const sweep = async (s: S) => { await s.r.sweep(); await s.r.run(); };
async function request(s: S) {
  await s.r.turn(ID);
  const f = join(s.awt, "refs", "handoff-1.md"); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, "# h\nbody\n");
  s.tools.set("refs.json", [{ ts: new Date(s.r.clock.now()).toISOString(), kind: "handoff", title: "handoff", target: f }]);
  writeSelfRequest(s.r.t.home, ID, s.r.clock.now());
  await s.r.turn(ID); await sweep(s);
}

test("G1.SEEDCAP the default seed cap is 32 KiB", () => { assert.equal(G12_DEFAULTS.seed_cap_bytes, 32 * 1024); });

test("G1.SEEDCAP cutSeed keeps the head, fits the cap and ends with a [cut: ...] line", () => {
  const seed = Array.from({ length: 2000 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");
  const out = cutSeed(seed, 32 * 1024);
  assert.ok(Buffer.byteLength(out) <= 32 * 1024); assert.ok(out.startsWith("line 0 ")); assert.match(out, /\[cut: \d+ lines to fit 32 KiB\]\n$/);
  assert.equal(cutSeed("small\n", 32 * 1024), "small\n");
});

test("G1.SEEDCAP a 40 KiB seed clears with a cut seed and one seed_too_big alarm", async () => {
  const s = await mk();
  s.tools.set("seed.txt", Array.from({ length: 800 }, (_, i) => `seed line ${i} ${"y".repeat(50)}`).join("\n") + "\n");
  await request(s);
  const sent = s.r.paseo.sent.map((x) => x.text);
  assert.ok(sent.includes("/clear"), JSON.stringify(historyOf(s.r.t)));
  const seed = sent.find((t) => t.startsWith("seed line 0 "));
  assert.ok(seed); assert.match(seed as string, /\[cut: \d+ lines to fit 32 KiB\]/);
  const a = alarmsOf(s).filter((x) => /seed_too_big/.test(x.key));
  assert.equal(a.length, 1); assert.match(a[0].text, /over the 32768 cap/);
  s.r.cleanup();
});

test("G1.SEEDCAP an empty seed alarms seed_empty and does not clear", async () => {
  const s = await mk();
  s.tools.set("seed.txt", "\n");
  await request(s);
  assert.equal(s.r.paseo.sent.some((x) => x.text === "/clear"), false);
  const a = alarmsOf(s).filter((x) => /seed_empty/.test(x.key));
  assert.equal(a.length, 1);
  s.r.cleanup();
});
