// G12 clear-and-respawn (SPEC g12-R58..g12-R66), offline: fake Paseo and clock from the harness, a fake `ens` and `awt` on disk
// (test/fixtures/ens-g12.ts), a real git repo in a temp dir for the wip path. Nothing here spends tokens or touches a live daemon.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { scan, usageSince } from "../server/transcript.mjs";
import { G12_DEFAULTS, effectsVerdict, isEnsLineage, lineageOf, readLineageLog, writeSelfRequest } from "../server/lineage.js";
import { G12_NOTICE } from "../server/types.js";
import type { Snap } from "../server/send.js";
import { MIN, cli, historyOf, rig, writeConfig, type Rig } from "./harness.js";
import { EFFECT, LINEAGE, REQUEST, SEED, SEED_MAX_BYTES, SHOW, fakeTools } from "./fixtures/ens-g12.js";

const ID = "agt_0001"; // the harness env's PASEO_AGENT_ID, so `pcic compact-me` names this agent
type Tools = ReturnType<typeof fakeTools>;
interface G { r: Rig; tools: Tools; seeding: string; alarms: string; log: string }

async function g12rig(o: { g12?: Record<string, unknown>; cfg?: Record<string, unknown>; snap?: Partial<Snap>; effects?: "stub" | "none"; label?: boolean } = {}): Promise<G> {
  const r = rig({ effects: o.effects === "stub" ? undefined : async () => "none", cfg: { minContextTokens: 1e9 } });
  const tools = fakeTools(join(r.t.dir, "tools"));
  const seeding = join(r.t.dir, "seeding"), alarms = join(r.t.dir, "alarm-inbox.jsonl");
  // scope "all": these tests cover G12 on task lineages; the seat-only default (g12-R67) is covered in g12-seat.test.ts
  writeConfig(r.t, { staggerSeconds: 0, minContextTokens: 1e9, g12: { enabled: true, scope: "all", ens_bin: tools.ens, awt_bin: tools.awt, seeding_dir: seeding, alarm_inbox: alarms, tokens: 1e9, ...o.g12 }, ...o.cfg });
  r.paseo.add(ID, { labels: o.label === false ? {} : { "ens/lineage": LINEAGE }, ...o.snap });
  await r.pcic.start(r.paseo);
  return { r, tools, seeding, alarms, log: join(r.t.home, "lineage.jsonl") };
}
const stateOf = (g: G, lineage = LINEAGE) => { try { return JSON.parse(readFileSync(join(g.r.t.home, "lineages", `${lineage.replace(/[^A-Za-z0-9._-]/g, "_")}.json`), "utf8")); } catch { return null; } };
const calls = (g: G): string[] => { try { return readFileSync(join(g.tools.state, "calls"), "utf8").split("\n").filter(Boolean); } catch { return []; } };
const ev = (g: G) => historyOf(g.r.t).map((h) => (h.reason ? `${h.event}:${h.reason}` : h.event));
const texts = (g: G) => g.r.paseo.sent.map((s) => s.text);
const handoff = (g: G, target: string) => g.tools.set("refs.json", [{ ts: new Date(g.r.clock.now() + 1000).toISOString(), kind: "handoff", title: "handoff", target }]);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const sweep = async (g: G) => { await g.r.sweep(); await g.r.run(); };

// ---- g12-R58 -------------------------------------------------------------------------------------------------
test("T60 the transcript reader reads output_tokens; usageSince sums once per message id after the cursor, skipping sidechains", () => {
  const at = (s: number) => new Date(Date.parse("2026-12-19T03:00:00Z") + s * 1000).toISOString();
  const e = (s: number, id: string | null, u: Record<string, unknown>, extra: Record<string, unknown> = {}) => JSON.stringify({ type: "assistant", timestamp: at(s), ...extra, message: { ...(id ? { id } : {}), model: "claude-opus-5-5", usage: u } });
  const lines = [
    e(1, "m1", { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }),
    e(2, "m2", { input_tokens: 3, output_tokens: 10, cache_read_input_tokens: 200, cache_creation_input_tokens: 0 }),
    e(3, "m2", { input_tokens: 3, output_tokens: 40, cache_read_input_tokens: 200, cache_creation_input_tokens: 0 }), // same message, final usage
    e(4, "m3", { input_tokens: 1, output_tokens: 1000 }, { isSidechain: true }),
    e(5, null, { input_tokens: 2, output_tokens: 9, cache_creation_input_tokens: 30, cache_creation: { ephemeral_1h_input_tokens: 30 } }),
  ];
  assert.equal(scan(lines).last?.outputTokens, 9);
  const u = usageSince(lines, Date.parse(at(1)));
  assert.deepEqual([u.input, u.output, u.cache_read, u.cache_write, u.write1h, u.entries], [5, 49, 200, 30, 30, 2]);
  assert.equal(u.newest, Date.parse(at(5)));
  assert.equal(usageSince(lines, Date.parse(at(9))).newest, null);
});

test("T61 per-turn sums: each turn end adds the new entries' tokens (output included) and their cost to the instance", async () => {
  const g = await g12rig();
  await g.r.turn(ID);
  const tp = join(g.r.t.dir, `${ID}.jsonl`);
  const t1 = g.r.clock.now() + MIN;
  for (const [s, id, out] of [[0, "m1", 10], [1, "m1", 25], [2, "m2", 5]] as const) appendFileSync(tp, JSON.stringify({ type: "assistant", timestamp: new Date(t1 + s * 1000).toISOString(), message: { id, model: "claude-opus-5-5", usage: { input_tokens: 4, output_tokens: out, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } } }) + "\n");
  g.r.clock.set(t1 + 5000); await g.r.turn(ID);
  const st = stateOf(g);
  assert.equal(st.turns, 2); assert.deepEqual(st.tokens, { input: 8, output: 30, cache_read: 2000, cache_write: 0 });
  assert.ok(st.cost > 0); assert.equal(st.cursor, t1 + 2000);
  g.r.clock.set(t1 + 9000); await g.r.turn(ID); assert.equal(stateOf(g).tokens.output, 30, "nothing counted twice");
  g.r.cleanup();
});

// ---- g12-R59 -------------------------------------------------------------------------------------------------
test("T62 flag off (default, or pcic enabled:false): no ens/awt call, no lineage file, nothing sent, even past every trigger", async () => {
  for (const cfg of [{ g12: undefined }, { enabled: false }]) {
    const g = await g12rig({ g12: { tokens: 1, turns: 1 } });
    const c = JSON.parse(readFileSync(join(g.r.t.home, "config.json"), "utf8"));
    if ("g12" in cfg) delete c.g12; else c.enabled = false;
    writeFileSync(join(g.r.t.home, "config.json"), JSON.stringify(c));
    writeSelfRequest(g.r.t.home, ID, g.r.clock.now());
    await g.r.turn(ID); await g.r.turn(ID); g.r.clock.set(g.r.clock.now() + 200 * MIN); await sweep(g);
    assert.deepEqual(calls(g), []); assert.equal(existsSync(join(g.r.t.home, "lineages")), false); assert.equal(existsSync(g.log), false);
    assert.deepEqual(texts(g).filter((x) => x.startsWith("[pcic g12]") || x === "/clear"), []);
    g.r.cleanup();
  }
});

test("T63 ids: the ens/lineage label names the lineage (#0 written lazily), else the agent id; a second agent with the same label is skipped", async () => {
  const g = await g12rig();
  assert.equal(stateOf(g), null);
  await g.r.turn(ID);
  const st = stateOf(g); assert.equal(st.lineage, LINEAGE); assert.equal(st.n, 0); assert.equal(st.agentId, ID);
  g.r.paseo.add("agt_2", { labels: { "ens/lineage": LINEAGE } }); await g.r.turn("agt_2");
  assert.ok(ev(g).includes("g12_skipped:lineage_other_agent")); assert.equal(stateOf(g).agentId, ID);
  g.r.paseo.add("agt_3", { labels: {} }); await g.r.turn("agt_3");
  assert.equal(stateOf(g, "agt_3").lineage, "agt_3");
  g.r.cleanup();
});

// ---- g12-R60 -------------------------------------------------------------------------------------------------
test("T64 tokens trigger: ens polled once per turn end; one quiet notice with a pcic- message id; no second notice", async () => {
  const g = await g12rig({ g12: { tokens: 100000 } });
  await g.r.turn(ID);
  assert.deepEqual(calls(g), [`ens lineage show ${LINEAGE} --json`, "ens lineage requests --json"]);
  assert.equal(texts(g).length, 1); assert.ok(texts(g)[0].startsWith("[pcic g12]")); assert.match(texts(g)[0], /tokens limit reached/);
  assert.match(String(g.r.paseo.sent[0].opts?.messageId), /^pcic-g12notice-/); assert.equal(g.r.paseo.sent[0].opts?.sourceAgentId, undefined);
  assert.equal(stateOf(g).fired.reason, "tokens");
  await g.r.turn(ID); assert.equal(texts(g).length, 1);
  g.r.cleanup();
});

test("T65 wall and turns triggers fire; the ledger config overrides; paused stops automatic triggers but not a respawn request", async () => {
  const w = await g12rig({ g12: { wall_minutes: 2 } });
  await w.r.turn(ID); assert.equal(stateOf(w).fired, null);
  w.r.clock.set(w.r.clock.now() + 3 * MIN); await w.r.turn(ID); assert.equal(stateOf(w).fired.reason, "wall"); w.r.cleanup();
  const t = await g12rig(); t.tools.set("show.json", SHOW({ config: { turns: 2 } }));
  await t.r.turn(ID); assert.equal(stateOf(t).fired, null); await t.r.turn(ID); assert.equal(stateOf(t).fired.reason, "turns"); t.r.cleanup();
  const p = await g12rig({ g12: { tokens: 100000 } }); p.tools.set("show.json", SHOW({ paused: true }));
  await p.r.turn(ID); assert.equal(stateOf(p).fired, null); assert.equal(texts(p).length, 0);
  p.tools.set("requests.json", [REQUEST(4, "respawn")]); await p.r.turn(ID);
  assert.equal(stateOf(p).fired.reason, "respawn"); assert.match(texts(p)[0], /A respawn request reached/); p.r.cleanup();
});

test("T66 a respawn request is acted on once per ledger line: it clears as reason respawn by backend, and the still-open line never fires again", async () => {
  const g = await g12rig();
  g.tools.set("requests.json", [REQUEST(7, "respawn"), REQUEST(8, "respawn", { lineage: "other/r1" })]);
  await g.r.turn(ID); assert.equal(stateOf(g).fired.reason, "respawn"); assert.equal(stateOf(g).fired.line, 7);
  handoff(g, "abc1234"); await g.r.turn(ID); await sweep(g);
  const end = readLineageLog(g.log).find((x) => x.kind === "instance_end");
  assert.equal(end.reason, "respawn"); assert.equal(end.by, "backend"); assert.equal(end.handoff_ref, "abc1234");
  await g.r.turn(ID); await g.r.turn(ID); // the request stays open in ens until ingest
  assert.equal(stateOf(g).fired, null); assert.ok(calls(g).includes("ens lineage requests --since 7 --json"));
  assert.equal(texts(g).filter((x) => x === "/clear").length, 1);
  g.r.cleanup();
});

test("T67 ens unavailable: nothing fires and the refusal is logged once; pcic compact-me is the agent's own request and clears at once (by self)", async () => {
  const g = await g12rig({ g12: { tokens: 100000 } });
  g.tools.set("show.json", "not json"); await g.r.turn(ID); await g.r.turn(ID);
  assert.equal(stateOf(g).fired, null); assert.equal(ev(g).filter((x) => x === "g12_refused:ens_unavailable").length, 1); assert.deepEqual(texts(g), []);
  g.tools.set("show.json", SHOW());
  writeConfig(g.r.t, { ...JSON.parse(readFileSync(join(g.r.t.home, "config.json"), "utf8")), g12: { ...JSON.parse(readFileSync(join(g.r.t.home, "config.json"), "utf8")).g12, tokens: 1e9 } });
  const out = await cli(["compact-me"], g.r.t.env); assert.equal(out.code, 0, out.stderr);
  assert.ok(existsSync(join(g.r.t.home, "requests", `${ID}.json`)));
  await g.r.turn(ID); assert.ok(existsSync(join(g.r.t.home, "requests", `${ID}.used`)));
  await sweep(g);
  const end = readLineageLog(g.log).find((x) => x.kind === "instance_end");
  assert.equal(end.reason, "request"); assert.equal(end.by, "self"); assert.ok(texts(g).includes("/clear"));
  g.r.cleanup();
});

// ---- the end-to-end path (g12-R61, g12-R63, g12-R64, g12-R66) ----------------------------------------------------------------
test("T68 e2e: trigger -> notice -> self handoff -> end and start rows and seeding signal before /clear -> /clear -> seed in one quiet message", async () => {
  const g = await g12rig({ g12: { tokens: 100000 } });
  let atClear: { rows: string[]; seeding: string | null } | null = null;
  const orig = g.r.paseo.onSend;
  g.r.paseo.onSend = async (id, text) => {
    if (text === "/clear" && !atClear) atClear = { rows: readLineageLog(g.log).map((x) => x.event_id), seeding: existsSync(join(g.seeding, ID)) ? readFileSync(join(g.seeding, ID), "utf8").trim() : null };
    await orig(id, text);
  };
  await g.r.turn(ID); // trigger fires, notice sent
  assert.equal(texts(g).length, 1);
  await sweep(g); assert.equal(texts(g).length, 1, "no clear before the agent hands off or the window ends");
  handoff(g, "f00dfeed"); g.r.clock.set(g.r.clock.now() + 2 * MIN); await g.r.turn(ID); // the agent's turn: commit, awt ref handoff
  const tClear = g.r.clock.now();
  await sweep(g);
  assert.deepEqual(texts(g).slice(1, 2), ["/clear"]);
  assert.deepEqual(atClear!.rows, [`${LINEAGE}#0:end`, `${LINEAGE}#1:start`]);
  assert.equal(atClear!.seeding, String(tClear + 120_000 + 60000), "g12-R73: the signal covers clear_timeout_s plus seeding_ms");
  const seedMsg = g.r.paseo.sent[2];
  assert.ok(seedMsg.text.startsWith(SEED.trimEnd())); assert.match(seedMsg.text, /AWT-RESUME-FIXTURE/);
  assert.match(String(seedMsg.opts?.messageId), /^pcic-g12seed-/); assert.match(String(g.r.paseo.sent[1].opts?.messageId), /^pcic-g12clear-/);
  assert.equal(existsSync(join(g.seeding, ID)), false, "seeding signal removed after the seed");
  const [end, start] = readLineageLog(g.log);
  assert.equal(end.kind, "instance_end"); assert.equal(end.instance_id, `${LINEAGE}#0`); assert.equal(end.prev_instance_id, null);
  assert.equal(end.reason, "tokens"); assert.equal(end.by, "self"); assert.equal(end.handoff, "self"); assert.equal(end.handoff_ref, "f00dfeed");
  assert.equal(end.session, `sid-${ID}`); assert.equal(end.turns, 2); assert.equal(end.open_tool_calls, 0); assert.deepEqual(end.pending_permissions, []);
  assert.ok("output" in end.tokens);
  assert.equal(start.kind, "instance_start"); assert.equal(start.prev_instance_id, `${LINEAGE}#0`); assert.equal(start.seed_sha256, sha(SEED));
  assert.ok(calls(g).includes(`ens seed ${LINEAGE} --instance 1`));
  const st = stateOf(g); assert.equal(st.n, 1); assert.equal(st.fired, null); assert.equal(st.turns, 0); assert.equal(st.streak, 0);
  assert.ok(ev(g).includes("g12_respawned:tokens")); assert.deepEqual(g.r.paseo.perm, []);
  assert.equal(existsSync(join(g.r.t.home, "lineages", `${LINEAGE.replace("/", "_")}.lock`)), false);
  g.r.cleanup();
});

test("T69 forced path: no handoff by window expiry -> wip ref from git stash create; branch, index and files untouched", async () => {
  const g = await g12rig({ g12: { tokens: 100000 } });
  const repo = join(g.r.t.dir, "repo"); mkdirSync(repo);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q"); writeFileSync(join(repo, "a.txt"), "one\n"); git("add", "a.txt"); git("commit", "-qm", "c1");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "a.txt"), "two\n");
  g.r.paseo.agents_.get(ID)!.snap.cwd = repo;
  await g.r.turn(ID); await g.r.turn(ID); await sweep(g);
  assert.equal(texts(g).includes("/clear"), false);
  g.r.clock.set(g.r.clock.now() + 16 * MIN); await sweep(g);
  assert.ok(texts(g).includes("/clear"));
  const end = readLineageLog(g.log)[0];
  assert.equal(end.by, "pcic-forced"); assert.equal(end.handoff, "wip"); assert.equal(end.handoff_ref, `refs/wip/${LINEAGE}/0`);
  assert.ok(git("rev-parse", `refs/wip/${LINEAGE}/0`).length >= 7);
  assert.equal(git("rev-parse", "HEAD"), head); assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "two\n"); assert.equal(git("status", "--porcelain"), "M a.txt");
  g.r.cleanup();
});

// ---- g12-R62 guards -------------------------------------------------------------------------------------------
test("T70 guard refusals: pending permission inside the window, background work, a running turn, the effect stub (unknown blocks; alarm after 2 x defer)", async () => {
  const perm = await g12rig({ g12: { tokens: 100000 }, snap: { pendingPermissions: [{ tool: "Bash" }] } });
  await perm.r.turn(ID); handoff(perm, "abc"); await perm.r.turn(ID); await sweep(perm);
  assert.ok(ev(perm).includes("g12_refused:pending_permission")); assert.equal(texts(perm).includes("/clear"), false); assert.deepEqual(perm.r.paseo.perm, []); perm.r.cleanup();

  const bg = await g12rig({ g12: { tokens: 100000 }, snap: { backgroundWork: { count: 1 } } });
  await bg.r.turn(ID); handoff(bg, "abc"); await bg.r.turn(ID); await sweep(bg);
  assert.ok(ev(bg).includes("g12_refused:background_work")); assert.equal(texts(bg).includes("/clear"), false); bg.r.cleanup();

  const run = await g12rig({ g12: { tokens: 100000 }, snap: { status: "running", activeTurn: { id: "t" } } });
  await run.r.turn(ID); handoff(run, "abc"); await run.r.turn(ID); await sweep(run);
  assert.ok(ev(run).includes("g12_refused:not_idle")); assert.equal(texts(run).includes("/clear"), false); run.r.cleanup();

  const fx = await g12rig({ g12: { tokens: 100000 }, effects: "stub" });
  fx.tools.set("effects.fail", "1"); // awt list effects fails: the answer is unknown, which blocks
  await fx.r.turn(ID); handoff(fx, "abc"); await fx.r.turn(ID); await sweep(fx); await sweep(fx);
  assert.equal(ev(fx).filter((x) => x === "g12_refused:effect_unknown").length, 1); assert.equal(texts(fx).includes("/clear"), false);
  assert.equal(existsSync(fx.alarms), false);
  fx.r.clock.set(fx.r.clock.now() + 31 * MIN); await sweep(fx); await sweep(fx);
  const al = readFileSync(fx.alarms, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(al.length, 1); assert.equal(al[0].source, "pcic-g12"); assert.equal(al[0].state, "open"); assert.equal(texts(fx).includes("/clear"), false);
  fx.r.cleanup();
});

test("T71 at window expiry a pending permission is cancelled (never answered) only through a cancel API; without one the clear stays refused", async () => {
  const no = await g12rig({ g12: { tokens: 100000 }, snap: { pendingPermissions: [{ tool: "Bash" }] } });
  await no.r.turn(ID); no.r.clock.set(no.r.clock.now() + 16 * MIN); await sweep(no);
  assert.ok(ev(no).includes("g12_refused:pending_permission_no_cancel_api")); assert.equal(texts(no).includes("/clear"), false); no.r.cleanup();

  const yes = await g12rig({ g12: { tokens: 100000 }, snap: { pendingPermissions: [{ tool: "Bash" }] } });
  const ref = yes.r.paseo.agents.ref; let cancels = 0;
  yes.r.paseo.agents.ref = (id: string) => Object.assign(ref(id), { cancel: async () => { cancels++; yes.r.paseo.agents_.get(id)!.snap.pendingPermissions = []; } });
  await yes.r.turn(ID); await sweep(yes); assert.equal(cancels, 0, "not inside the window");
  yes.r.clock.set(yes.r.clock.now() + 16 * MIN); await sweep(yes);
  assert.equal(cancels, 1); assert.ok(texts(yes).includes("/clear"));
  assert.deepEqual(readLineageLog(yes.log)[0].pending_permissions, [{ tool: "Bash", action: "cancelled" }]);
  assert.match(texts(yes).at(-1)!, /Permissions cancelled at the clear \(never answered\): Bash/);
  assert.deepEqual(yes.r.paseo.perm, []);
  yes.r.cleanup();
});

// ---- g12-R63, g12-R65 ---------------------------------------------------------------------------------------------
test("T72 seed failure = no clear (and no rows); retried after 5 min; three in a row park the lineage with one row and one alarm", async () => {
  const g = await g12rig();
  g.tools.set("seed.fail", "1");
  writeSelfRequest(g.r.t.home, ID, g.r.clock.now()); await g.r.turn(ID); await sweep(g);
  assert.equal(texts(g).includes("/clear"), false); assert.deepEqual(readLineageLog(g.log), []); assert.ok(ev(g).includes("g12_failed:seed_failed:3"));
  await sweep(g); assert.equal(calls(g).filter((c) => c.startsWith("ens seed")).length, 1, "backoff");
  for (let i = 0; i < 2; i++) { g.r.clock.set(g.r.clock.now() + 6 * MIN); await sweep(g); }
  assert.equal(calls(g).filter((c) => c.startsWith("ens seed")).length, 3);
  const st = stateOf(g); assert.equal(st.parked, true); assert.equal(st.fired, null);
  const rows = readLineageLog(g.log); assert.equal(rows.length, 1); assert.equal(rows[0].kind, "lineage_parked");
  assert.equal(readFileSync(g.alarms, "utf8").trim().split("\n").length, 1);
  g.r.clock.set(g.r.clock.now() + 60 * MIN); writeSelfRequest(g.r.t.home, ID, g.r.clock.now()); await g.r.turn(ID); await sweep(g);
  assert.equal(calls(g).filter((c) => c.startsWith("ens seed")).length, 3, "parked: nothing more"); assert.equal(texts(g).includes("/clear"), false);
  g.r.cleanup();
});

// ---- g12-R64 ------------------------------------------------------------------------------------------------
test("T73 a lost instance (status error, or a session change pcic did not make) gets its end row when the sweep sees it; a kill ends as killed and archives", async () => {
  const g = await g12rig();
  await g.r.turn(ID);
  g.r.paseo.agents_.get(ID)!.snap.status = "error"; await sweep(g);
  const end = readLineageLog(g.log)[0]; assert.equal(end.reason, "lost:error"); assert.equal(end.instance_id, `${LINEAGE}#0`); assert.equal(stateOf(g).n, 1); assert.equal(stateOf(g).streak, 1);
  g.r.paseo.agents_.get(ID)!.snap.status = "idle"; await g.r.turn(ID); await sweep(g);
  g.r.writeSession(ID, { sessionId: "sid-other" }); await sweep(g);
  assert.equal(readLineageLog(g.log)[1].reason, "lost:session_changed"); assert.equal(stateOf(g).streak, 2);
  g.r.cleanup();

  const k = await g12rig();
  k.tools.set("requests.json", [REQUEST(3, "kill")]); await k.r.turn(ID); await sweep(k);
  const row = readLineageLog(k.log)[0]; assert.equal(row.reason, "killed"); assert.equal(row.by, "backend");
  assert.deepEqual(k.r.paseo.archived, [ID]); assert.equal(texts(k).includes("/clear"), false);
  await k.r.call("agent.archive.after", { agent: { id: ID } }); assert.equal(readLineageLog(k.log).length, 1, "no second row for pcic's own archive");
  k.r.cleanup();
});

test("T74 parking from lost instances; lifted only after the ledger showed the park and then no longer does", async () => {
  const g = await g12rig();
  for (let i = 0; i < 3; i++) { await g.r.turn(ID); g.r.paseo.agents_.get(ID)!.snap.status = "error"; await sweep(g); g.r.paseo.agents_.get(ID)!.snap.status = "idle"; }
  assert.equal(stateOf(g).parked, true); assert.ok(readLineageLog(g.log).some((x) => x.kind === "lineage_parked"));
  await g.r.turn(ID); assert.equal(stateOf(g).parked, true, "the ledger has not shown the park yet");
  g.tools.set("show.json", SHOW({ parked: true })); await g.r.turn(ID); assert.equal(stateOf(g).parked, true);
  g.tools.set("show.json", SHOW()); await g.r.turn(ID);
  assert.equal(stateOf(g).parked, false); assert.equal(stateOf(g).streak, 0); assert.ok(ev(g).includes("g12_unparked"));
  g.r.cleanup();
});

// ---- final ens and awt shapes (G12.T2) -----------------------------------------------------------------------
test("T75 effectsVerdict: begun blocks, unknown blocks, planned/sent/dropped do not, anything unreadable is unknown", () => {
  assert.equal(effectsVerdict([]), "none");
  assert.equal(effectsVerdict([EFFECT("planned"), EFFECT("sent"), EFFECT("dropped")]), "none");
  assert.equal(effectsVerdict([EFFECT("sent"), EFFECT("begun")]), "begun");
  assert.equal(effectsVerdict([EFFECT("unknown"), EFFECT("sent")]), "unknown");
  assert.equal(effectsVerdict([EFFECT("unknown"), EFFECT("begun")]), "begun");
  assert.equal(effectsVerdict(null), "unknown"); assert.equal(effectsVerdict({}), "unknown"); assert.equal(effectsVerdict([{ id: "x" }]), "unknown");
});

test("T76 the awt in-flight guard runs `awt list effects --json` with AWT_DIR set: begun and unknown block the clear, sent lets it through", async () => {
  const run = async (rows: unknown, fail = false) => {
    const g = await g12rig({ g12: { tokens: 100000 }, effects: "stub" });
    g.tools.set("effects.json", rows); if (fail) g.tools.set("effects.fail", "1");
    await g.r.turn(ID); handoff(g, "abc"); await g.r.turn(ID); await sweep(g);
    return g;
  };
  const begun = await run([EFFECT("begun")]);
  assert.ok(ev(begun).includes("g12_refused:effect_begun")); assert.equal(texts(begun).includes("/clear"), false);
  assert.ok(calls(begun).includes("awt list effects --json")); assert.ok(calls(begun).includes(`awtdir=${join(begun.r.t.dir, "awt")}`));
  begun.r.cleanup();
  const unk = await run([EFFECT("unknown")]);
  assert.ok(ev(unk).includes("g12_refused:effect_unknown")); assert.equal(texts(unk).includes("/clear"), false); unk.r.cleanup();
  const bad = await run([], true);
  assert.ok(ev(bad).includes("g12_refused:effect_unknown")); assert.equal(texts(bad).includes("/clear"), false); bad.r.cleanup();
  const ok = await run([EFFECT("sent"), EFFECT("planned")]);
  assert.ok(texts(ok).includes("/clear")); ok.r.cleanup();
});

test("T77 final ens shapes: show with instance ids, requests with traits and a --since cursor (never acts twice), seed cap 32768", async () => {
  const g = await g12rig();
  g.tools.set("show.json", SHOW({ config: { tokens: 1e9 }, instances: { last: `${LINEAGE}#2`, open: [`${LINEAGE}#2`] } }));
  g.tools.set("requests.json", [REQUEST(41, "respawn", { traits: "none" })]);
  await g.r.turn(ID);
  assert.equal(stateOf(g).fired.line, 41); assert.equal(stateOf(g).reqSince, 41);
  g.tools.set("requests.json", [REQUEST(41, "respawn"), REQUEST(44, "kill")]); await g.r.turn(ID);
  assert.ok(calls(g).includes("ens lineage requests --since 41 --json"));
  assert.deepEqual(stateOf(g).acted, [41, 44]);
  assert.equal(G12_DEFAULTS.seed_cap_bytes, SEED_MAX_BYTES);
  g.r.cleanup();
});

test("T78 the notice and AGENTS.md name pcic compact-me as the one request path, and no awt_compact_me tool", () => {
  assert.match(G12_NOTICE, /pcic compact-me/); assert.doesNotMatch(G12_NOTICE, /awt_compact_me/);
  const agents = readFileSync(join(import.meta.dirname, "..", "AGENTS.md"), "utf8");
  assert.match(agents, /pcic compact-me/); assert.doesNotMatch(agents, /awt_compact_me/);
});

// ---- G12.T3: lineage ids in ens's accepted form (task/run) -------------------------------------------------
test("T79 lineageOf: ens/lineage label, then ens.task when already task/run, then ens.task + / + ens.run, else the agent id", () => {
  assert.equal(lineageOf({ id: "a1", labels: { "ens/lineage": "G12.T3/r1", "ens.task": "X/y", "ens.run": "r9" } }), "G12.T3/r1");
  assert.equal(lineageOf({ id: "a1", labels: { "ens.task": "G12.T3/r1", "ens.run": "r9" } }), "G12.T3/r1");
  assert.equal(lineageOf({ id: "a1", labels: { "ens.task": "G12.T3", "ens.run": "r2" } }), "G12.T3/r2");
  assert.equal(lineageOf({ id: "a1", labels: { "ens.task": "G12.T3" } }), "a1");
  assert.equal(lineageOf({ id: "a1", labels: {} }), "a1"); assert.equal(lineageOf({ id: "a1" }), "a1");
  for (const ok of ["G12.T3/r1", "a.b/c-d"]) assert.equal(isEnsLineage(ok), true, ok);
  for (const bad of ["G12.D-r2", "a1", "a/b/c", "a/", "/b", "a#1/b", "a b/c", ""]) assert.equal(isEnsLineage(bad), false, bad);
});

test("T80 ens.task + ens.run labels name the lineage and the state file", async () => {
  const g = await g12rig({ label: false });
  g.r.paseo.add("agt_4", { labels: { "ens.task": "G12.T3", "ens.run": "r1" } }); await g.r.turn("agt_4");
  const st = stateOf(g, "G12.T3/r1"); assert.equal(st.lineage, "G12.T3/r1"); assert.equal(st.agentId, "agt_4");
  assert.ok(calls(g).includes("ens lineage show G12.T3/r1 --json"));
  g.r.cleanup();
});

test("T81 non-ens lineage (agent id, dash form G12.D-r2, bad form): tracked locally, no lineage.jsonl rows, one log line per agent", async () => {
  const g = await g12rig({ label: false });
  const cases: [string, Record<string, string>][] = [["agt_5", {}], ["agt_6", { "ens.task": "G12.D-r2" }], ["agt_7", { "ens/lineage": "no-slash" }], ["agt_8", { "ens.task": "a/b/c" }]];
  for (const [id, labels] of cases) {
    g.r.paseo.add(id, { labels });
    await g.r.turn(id); await g.r.turn(id);
    await g.r.call("agent.archive.after", { agent: { id } }); // would write an instance_end row
    const st = stateOf(g, lineageOf({ id, labels })); assert.ok(st, id); assert.equal(st.agentId, id);
    assert.equal(g.r.logs.filter((l) => l.includes("not task/run") && l.includes(lineageOf({ id, labels }))).length, 1, `one log line for ${id}`);
  }
  assert.equal(existsSync(g.log), false, "no rows for any non-ens lineage");
  g.r.paseo.add("agt_9", { labels: { "ens.task": "G12.T3", "ens.run": "r1" } }); await g.r.turn("agt_9");
  await g.r.call("agent.archive.after", { agent: { id: "agt_9" } });
  assert.equal(readLineageLog(g.log).length, 1, "an ens lineage still writes its row");
  g.r.cleanup();
});

// ---- G1.REVIVE ------------------------------------------------------------------------------------------------
test("T107 an archived lineage is revived by the agent's next turn and reads its request; other ends stay dead; a skipped request is logged", async () => {
  const g = await g12rig();
  await g.r.turn(ID);
  await g.r.call("agent.archive.after", { agent: { id: ID } });
  assert.equal(stateOf(g).killed, true); assert.equal(stateOf(g).killedWhy, "archived");
  // still archived in Paseo: no revival, the request is logged and left unread
  g.r.paseo.agents_.get(ID)!.snap.archivedAt = "x";
  writeSelfRequest(g.r.t.home, ID, g.r.clock.now()); await g.r.turn(ID);
  assert.ok(ev(g).includes("g12_skipped:killed")); assert.equal(stateOf(g).killed, true);
  assert.ok(existsSync(join(g.r.t.home, "requests", `${ID}.json`)), "request left unconsumed");
  // live again: revived as the next instance, request read
  g.r.paseo.agents_.get(ID)!.snap.archivedAt = null;
  await g.r.turn(ID);
  assert.ok(ev(g).includes("g12_revived:archived_undone")); assert.ok(!stateOf(g).killed); assert.equal(stateOf(g).n, 1);
  assert.ok(!existsSync(join(g.r.t.home, "requests", `${ID}.json`)), "request read");
  assert.equal(readLineageLog(g.log)[0].reason, "lost:archived", "the earlier end row stays");
  g.r.cleanup();

  // legacy state (no killedWhy): the last lineage row says lost:archived, so it revives too
  const l = await g12rig();
  await l.r.turn(ID); await l.r.call("agent.archive.after", { agent: { id: ID } });
  const f = join(l.r.t.home, "lineages", `${LINEAGE.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
  const st = JSON.parse(readFileSync(f, "utf8")); delete st.killedWhy; writeFileSync(f, JSON.stringify(st));
  await l.r.turn(ID); assert.ok(ev(l).includes("g12_revived:archived_undone"));
  l.r.cleanup();

  // pcic's own kill stays dead
  const k = await g12rig();
  k.tools.set("requests.json", [REQUEST(3, "kill")]); await k.r.turn(ID); await sweep(k);
  assert.equal(stateOf(k).killedWhy, "killed"); k.r.paseo.agents_.get(ID)!.snap.archivedAt = null;
  await k.r.turn(ID); assert.ok(!ev(k).includes("g12_revived:archived_undone")); assert.equal(stateOf(k).killed, true);
  k.r.cleanup();
});
