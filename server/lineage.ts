// G12: agents compact themselves, clear-and-respawn (SPEC R58..R66; interface opspecs/platform/ens/plans/G12-clear-respawn-interface.md r3).
// Everything here runs only when config `g12.enabled` is true (default false): with it off, no hook below does anything.
// Respawn is `/clear` plus a reseed on the same Paseo agent (option A), so its id, labels, watches and worktree carry over.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWrite, priceFor, readJson, safeName } from "../server/common.mjs";
import { tailLines, usageSince } from "../server/transcript.mjs";
import { MSG_PREFIX } from "../shared/cold-card.js";
import type { Handle, Outcome, PaseoLike, Snap } from "./send.js";
import type { Store } from "./store.js";
import { G12_NOTICE, type Config } from "./types.js";

export const LINEAGE_LABEL = "ens/lineage";
const SENTINEL_SHARED = "/var/lib/paseo/.paseo/plugin-data/sentinel/shared";
export const G12_DEFAULTS = {
  enabled: false, tokens: 300000, wall_minutes: 120, turns: 60, defer_minutes: 15, action: "respawn" as "respawn" | "compact",
  park_after: 3, seed_cap_bytes: 96 * 1024, seeding_ms: 60000, clear_timeout_s: 120, cmd_timeout_ms: 30000,
  ens_bin: "ens", ens_dir: "" as string, awt_bin: "awt", git_bin: "git",
  lineage_log: "" as string, // default $PCIC_HOME/lineage.jsonl
  seeding_dir: join(SENTINEL_SHARED, "seeding"), alarm_inbox: join(SENTINEL_SHARED, "alarm-inbox.jsonl"),
};
export type G12Cfg = typeof G12_DEFAULTS;
const TRIGGER_KEYS = ["tokens", "wall_minutes", "turns", "defer_minutes", "action"] as const;

/** R59: the effective G12 config: defaults, then config.json `g12`, then (for trigger keys only) the lineage's ledger config. */
export function g12Config(cfg: Config, lineage: Record<string, unknown> = {}): G12Cfg {
  const out: Record<string, unknown> = { ...G12_DEFAULTS };
  const own = (cfg.g12 ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(own)) if (k in G12_DEFAULTS && typeof v === typeof (G12_DEFAULTS as any)[k]) out[k] = v;
  for (const k of TRIGGER_KEYS) { const v = lineage[k]; if (k === "action" ? v === "respawn" || v === "compact" : typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v; }
  return out as G12Cfg;
}

export interface Fired { reason: string; by: string; at: number; deadline: number; notified: boolean; line?: number; retryAt?: number }
export interface LineageState {
  lineage: string; agentId: string; n: number; start: number; turns: number; cursor: number; session: string | null; traitSet: string;
  tokens: { input: number; output: number; cache_read: number; cache_write: number }; cost: number; contextTokens: number | null;
  fired: Fired | null; selfAt: number | null; streak: number; parked: boolean; reqSince: number | null; acted: number[]; alerted: string[]; refused: string[];
  killed?: boolean; prevSession?: string | null; parkSeen?: boolean; lostWhy?: string;
}
export type Effects = (awtDir: string | null) => Promise<"none" | "begun" | "unknown">;
/** Kept for tests that want the fail-safe answer: "unknown" blocks a clear. */
export const effectsStub: Effects = async () => "unknown";
/** R62: rows of `awt list effects --json` -> the clear guard. `begun` (a send in flight) or `unknown` (a person must look) or any unreadable answer blocks; `planned`, `sent`, `dropped` do not. */
export function effectsVerdict(rows: unknown): "none" | "begun" | "unknown" {
  if (!Array.isArray(rows)) return "unknown";
  let unknown = false;
  for (const r of rows) {
    const s = (r as { state?: unknown } | null)?.state;
    if (s === "begun") return "begun";
    if (s === "unknown" || typeof s !== "string") unknown = true;
  }
  return unknown ? "unknown" : "none";
}

export interface G12Deps {
  home: string; env: NodeJS.ProcessEnv; now: () => number; cfg: () => Config; store: Store; log: (m: string) => void;
  paseo: () => PaseoLike | null;
  sender: { turn(id: string, text: string, s: number, messageId?: string): Promise<Outcome>; say(id: string, text: string, messageId?: string): Promise<boolean>; compact(id: string, s: number, messageId?: string): Promise<Outcome> };
  effects?: Effects;
}
interface Run { code: number; out: string }
interface AgentView { id: string; cwd: string; labels: Record<string, string>; job: unknown; state: string; turnStart: number | null }

/** The form ens accepts for a lineage id: task/run (e.g. G12.T3/r1). Anything else is tracked locally but never written to lineage.jsonl. */
export const ENS_LINEAGE = /^[^/#\s]+\/[^/#\s]+$/;
export const isEnsLineage = (l: string): boolean => ENS_LINEAGE.test(l);
/** Order: label ens/lineage; label ens.task when already task/run; ens.task + "/" + ens.run; else the agent id (non-ens). */
export const lineageOf = (a: { id: string; labels?: Record<string, string> }): string => {
  const l = a.labels ?? {};
  if (l[LINEAGE_LABEL]) return l[LINEAGE_LABEL];
  const task = l["ens.task"];
  if (task && isEnsLineage(task)) return task;
  if (task && l["ens.run"]) return `${task}/${l["ens.run"]}`;
  return a.id;
};
export const instanceId = (lineage: string, n: number) => `${lineage}#${n}`;
const refName = (lineage: string, n: number) => `refs/wip/${lineage.replace(/[^A-Za-z0-9._/-]/g, "_").replace(/\.\.+/g, "_").replace(/\/+$/, "")}/${n}`;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function makeG12(d: G12Deps) {
  const busy = new Set<string>(); // agent ids with a clear in flight in this process
  const p = (...a: string[]) => join(d.home, "lineages", ...a);
  const g = (extra: Record<string, unknown> = {}) => g12Config(d.cfg(), extra);
  const on = () => d.cfg().enabled && d.cfg().g12?.enabled === true; // `enabled: false` still turns everything off (R2)
  const logPath = () => g().lineage_log || join(d.home, "lineage.jsonl");

  const run = (bin: string, args: string[], o: { cwd?: string; ms?: number; env?: NodeJS.ProcessEnv } = {}): Promise<Run> => new Promise((ok) => {
    try {
      const c = execFile(bin, args, { cwd: o.cwd, env: o.env ?? d.env, timeout: o.ms ?? g().cmd_timeout_ms, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
        (err, out) => ok({ code: err ? (typeof (err as any).code === "number" ? (err as any).code : 1) : 0, out: String(out ?? "") }));
      c.stdin?.end();
    } catch { ok({ code: 127, out: "" }); }
  });
  const ens = (args: string[]) => { const c = g(); return run(c.ens_bin, c.ens_dir ? [...args, "--dir", c.ens_dir] : args); };
  const json = (r: Run): any => { if (r.code !== 0) return null; try { return JSON.parse(r.out); } catch { return null; } };
  // R62: `AWT_DIR=<dir> awt list effects --json` (read-only; about 280 ms on the box). No awt dir, a failed call or bad output is "unknown", which blocks.
  const realEffects: Effects = async (awtDir) => {
    if (!awtDir) return "unknown";
    return effectsVerdict(json(await run(g().awt_bin, ["list", "effects", "--json"], { ms: 5000, env: { ...d.env, AWT_DIR: awtDir } })));
  };
  const effects = d.effects ?? realEffects;

  // ---- state (R59: the instance counter lives in $PCIC_HOME/lineages/) ----------------------------
  const load = (lineage: string): LineageState | null => readJson(p(`${safeName(lineage)}.json`));
  const save = (st: LineageState) => atomicWrite(p(`${safeName(st.lineage)}.json`), JSON.stringify(st));
  const fresh = (lineage: string, agentId: string, n: number, t: number, traitSet = "none"): LineageState => ({
    lineage, agentId, n, start: t, turns: 0, cursor: t, session: null, traitSet, tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, cost: 0, contextTokens: null,
    fired: null, selfAt: null, streak: 0, parked: false, reqSince: null, acted: [], alerted: [], refused: [],
  });
  // A lineage that is not task/run is non-ens: ens-ingest would skip its rows, so none are written; one log line per agent.
  const nonEns = new Set<string>();
  const noteNonEns = (agent: string, lid: string) => { if (!nonEns.has(agent)) { nonEns.add(agent); d.log(`pcic: g12 lineage ${lid} is not task/run: tracked locally, no lineage rows`); } };
  const row = (ev: Record<string, unknown>) => {
    const lid = String(ev.lineage_id ?? "");
    if (!isEnsLineage(lid)) { noteNonEns(String(ev.agent_id ?? lid), lid); return; }
    const f = logPath(); mkdirSync(dirname(f), { recursive: true }); appendFileSync(f, JSON.stringify({ v: 3, ...ev }) + "\n"); };
  const hist = (agent: string, event: string, reason?: string) => d.store.hist({ agent, event, reason });
  const alarm = (st: LineageState, key: string, text: string) => {
    if (st.alerted.includes(key)) return;
    st.alerted.push(key);
    try { const f = g().alarm_inbox; mkdirSync(dirname(f), { recursive: true }); appendFileSync(f, JSON.stringify({ ts: d.now(), source: "pcic-g12", key: `g12:${st.lineage}:${key}`, state: "open", text }) + "\n"); } catch { d.log("pcic: g12 alarm write failed"); }
  };
  const refuse = (st: LineageState, why: string) => { if (!st.refused.includes(why)) { st.refused.push(why); hist(st.agentId, "g12_refused", why); } };

  // ---- R58: per-turn sums ---------------------------------------------------------------------------
  async function account(st: LineageState) {
    const rec = d.store.session(st.agentId);
    if (!rec?.transcriptPath) return;
    if (rec.sessionId && !st.session && rec.sessionId !== st.prevSession) st.session = rec.sessionId; // the record may still name the session before the clear
    const u = usageSince(await tailLines(rec.transcriptPath), st.cursor);
    if (u.newest === null) return;
    st.tokens.input += u.input; st.tokens.output += u.output; st.tokens.cache_read += u.cache_read; st.tokens.cache_write += u.cache_write;
    const pr = priceFor(u.model, d.cfg()) as { input: number; output: number; read: number; write5m: number; write1h: number } | null;
    if (pr) st.cost += (u.input * pr.input + u.output * pr.output + u.cache_read * pr.read + u.write1h * pr.write1h + (u.cache_write - u.write1h) * pr.write5m) / 1e6;
    st.cursor = u.newest;
  }

  const endRow = (st: LineageState, reason: string, by: string, extra: Record<string, unknown> = {}) => {
    const id = instanceId(st.lineage, st.n);
    row({ event_id: `${id}:end`, kind: "instance_end", lineage_id: st.lineage, instance_id: id, prev_instance_id: st.n > 0 ? instanceId(st.lineage, st.n - 1) : null,
      agent_id: st.agentId, session: st.session, trait_set: st.traitSet, reason, by, start: new Date(st.start).toISOString(), end: new Date(d.now()).toISOString(),
      turns: st.turns, tokens: st.tokens, cost_usd: Math.round(st.cost * 1e4) / 1e4, handoff: null, handoff_ref: null, pending_permissions: [], open_tool_calls: 0, ...extra });
  };
  const failed = (st: LineageState, kind: string) => { // R65: consecutive platform failures park the lineage
    st.streak++;
    hist(st.agentId, "g12_failed", kind);
    if (st.streak >= g().park_after && !st.parked) {
      st.parked = true; st.fired = null;
      row({ event_id: `${st.lineage}:parked:${d.now()}`, kind: "lineage_parked", lineage_id: st.lineage, agent_id: st.agentId, after: st.streak, last: kind, at: new Date(d.now()).toISOString() });
      alarm(st, "parked", `pcic g12: lineage ${st.lineage} parked after ${st.streak} failures in a row (last ${kind}); ens resume-clear --unpark lifts it`);
    }
  };

  // ---- R60: triggers, polled once per turn end -------------------------------------------------------
  // A turn end and a sweep never interleave on one agent: each reads, changes and writes the lineage file in turn.
  const chains = new Map<string, Promise<void>>();
  function serial(id: string, fn: () => Promise<void>): Promise<void> {
    const p = (chains.get(id) ?? Promise.resolve()).then(fn);
    const tail = p.catch(() => {});
    chains.set(id, tail);
    void tail.then(() => { if (chains.get(id) === tail) chains.delete(id); });
    return p;
  }
  // a turn end that arrives during pcic's own /clear (busy) returns at once, so the clear never waits on itself
  const afterTurn = (a: AgentView, snap: Snap | null): Promise<void> => (!on() || busy.has(a.id) ? Promise.resolve() : serial(a.id, () => turnEnd(a, snap)));
  async function turnEnd(a: AgentView, snap: Snap | null): Promise<void> {
    if (busy.has(a.id)) return;
    const lineage = lineageOf(a);
    if (!isEnsLineage(lineage)) noteNonEns(a.id, lineage);
    const t = d.now();
    let st = load(lineage);
    if (!st) st = fresh(lineage, a.id, 0, t); // #0 is written lazily on the first event
    if (st.agentId !== a.id) { hist(a.id, "g12_skipped", "lineage_other_agent"); return; }
    if (st.killed) return;
    st.turns++; st.lostWhy = undefined;
    try { await account(st); } catch {}
    const used = Number(snap?.lastUsage?.contextWindowUsedTokens);
    st.contextTokens = Number.isFinite(used) && used > 0 ? used : d.store.session(a.id)?.contextTokens ?? st.contextTokens;
    await poll(a, st);
    save(st);
  }

  async function poll(a: AgentView, st: LineageState) {
    const show = json(await ens(["lineage", "show", st.lineage, "--json"]));
    if (!show || typeof show !== "object") { refuse(st, "ens_unavailable"); return; } // fail safe: no ens, no trigger
    if (show.parked) { st.parked = true; st.parkSeen = true; return; }
    if (st.parked) { // R65: lifted only once the ledger showed the park and then no longer does (ens resume-clear --unpark)
      if (!st.parkSeen) return;
      st.parked = false; st.parkSeen = false; st.streak = 0; hist(a.id, "g12_unparked");
    }
    const c = g(show.config ?? {});
    const t = d.now();
    // explicit requests from the ledger: act once per request line (R64)
    const reqs = json(await ens(["lineage", "requests", ...(st.reqSince !== null ? ["--since", String(st.reqSince)] : []), "--json"]));
    if (Array.isArray(reqs)) {
      for (const r of reqs) {
        if (!r || r.lineage !== st.lineage || typeof r.line !== "number" || st.acted.includes(r.line)) continue;
        st.reqSince = Math.max(st.reqSince ?? 0, r.line);
        if (r.kind === "kill") { st.acted.push(r.line); st.fired = { reason: "killed", by: "backend", at: t, deadline: t, notified: true, line: r.line }; return; }
        if (r.kind === "respawn" && st.fired?.reason !== "killed") {
          st.acted.push(r.line);
          // a respawn request stays open in ens until an end event with reason respawn, so it takes over a trigger already fired
          if (st.fired) Object.assign(st.fired, { reason: "respawn", by: "backend", line: r.line });
          else st.fired = { reason: "respawn", by: "backend", at: t, deadline: t + c.defer_minutes * 60e3, notified: false, line: r.line };
        }
      }
    }
    if (show.killed && !st.killed && st.fired?.reason !== "killed") { st.fired = { reason: "killed", by: "backend", at: t, deadline: t, notified: true }; return; }
    // the agent's own request: `pcic compact-me` is the one request path (there is no awt tool for it), kept locally
    const req = readJson(join(d.home, "requests", `${safeName(a.id)}.json`));
    if (req && Number.isFinite(req.at)) {
      try { renameSync(join(d.home, "requests", `${safeName(a.id)}.json`), join(d.home, "requests", `${safeName(a.id)}.used`)); } catch {}
      st.selfAt = req.at;
      if (!st.fired) st.fired = { reason: "request", by: "self", at: t, deadline: t, notified: true };
    }
    if (!st.fired && !show.paused) {
      const why = st.contextTokens !== null && st.contextTokens >= c.tokens ? "tokens" : t - st.start >= c.wall_minutes * 60e3 ? "wall" : st.turns >= c.turns ? "turns" : null;
      if (why) st.fired = { reason: why, by: "pcic-forced", at: t, deadline: t + c.defer_minutes * 60e3, notified: false };
    }
    if (st.fired && !st.fired.notified) {
      st.fired.notified = true;
      const text = G12_NOTICE.replace("{why}", st.fired.reason === "respawn" ? "A respawn request" : `The ${st.fired.reason} limit`).replaceAll("{min}", String(c.defer_minutes));
      hist(a.id, "g12_notice", st.fired.reason);
      if (!(await d.sender.say(a.id, text, `${MSG_PREFIX}g12notice-${safeName(instanceId(st.lineage, st.n))}`))) hist(a.id, "g12_notice_failed");
    }
  }

  // ---- R61: handoff ref written by the agent after the request ---------------------------------------
  async function handoffSince(awtDir: string | null, since: number): Promise<string | null> {
    if (!awtDir) return null;
    const refs = json(await run(g().awt_bin, ["list", "refs", "--json", "--dir", awtDir], { ms: 5000 }));
    if (!Array.isArray(refs)) return null;
    let best: { at: number; target: string } | null = null;
    for (const r of refs) { const at = Date.parse(r?.ts ?? ""); if (r?.kind === "handoff" && typeof r.target === "string" && at >= since && (!best || at > best.at)) best = { at, target: r.target }; }
    return best?.target ?? null;
  }
  /** R61: the wip path. `git stash create` writes a commit without touching the branch, index or files; a clean tree gives HEAD. */
  async function wipRef(cwd: string, st: LineageState): Promise<string | null> {
    if (!cwd) return null;
    const git = g().git_bin;
    const s = await run(git, ["-C", cwd, "-c", "user.name=pcic", "-c", "user.email=pcic@localhost", "stash", "create", `pcic g12 wip ${instanceId(st.lineage, st.n)}`], { ms: 15000 });
    if (s.code !== 0) return null;
    const sha = s.out.trim();
    if (!sha) { const h = await run(git, ["-C", cwd, "rev-parse", "HEAD"], { ms: 5000 }); return h.code === 0 ? h.out.trim() || null : null; }
    const name = refName(st.lineage, st.n);
    return (await run(git, ["-C", cwd, "update-ref", name, sha], { ms: 5000 })).code === 0 ? name : sha;
  }

  // ---- R62: guards ------------------------------------------------------------------------------------
  async function guards(a: AgentView, st: LineageState, h: Handle, expired: boolean, kill: boolean): Promise<{ why: string | null; cancelled: { tool: string; action: string }[] }> {
    const cancelled: { tool: string; action: string }[] = [];
    try { await h.refresh(); } catch { return { why: "not_idle", cancelled }; }
    const s = h.current();
    if (!s) return { why: "gone", cancelled };
    if (s.archivedAt) return { why: "archived", cancelled };
    if ((s.status !== "idle" && s.status !== "closed") || s.activeTurn || a.turnStart !== null) {
      if (!(s.pendingPermissions?.length && expired)) return { why: "not_idle", cancelled };
    }
    if ((Number(s.backgroundWork?.count) || 0) > 0) return { why: "background_work", cancelled };
    if (a.job || a.state === "checkpoint" || a.state === "compact" || a.state === "queued") return { why: "pcic_job", cancelled };
    if (st.parked) return { why: "parked", cancelled };
    const perms = s.pendingPermissions ?? [];
    if (perms.length) {
      if (!expired || kill) return { why: "pending_permission", cancelled };
      // Never answered. Only the Paseo cancel API, only at window expiry; the plugin handle (0.16.1) has none yet, so this stays blocked.
      const cancel = (h as unknown as { cancel?: () => Promise<unknown> }).cancel;
      if (typeof cancel !== "function") return { why: "pending_permission_no_cancel_api", cancelled };
      try { await cancel.call(h); } catch { return { why: "cancel_failed", cancelled }; }
      for (const x of perms as any[]) cancelled.push({ tool: String(x?.tool ?? x?.name ?? x?.toolName ?? "unknown").slice(0, 80), action: "cancelled" });
      try { await h.refresh(); } catch {}
      const s2 = h.current();
      if (!s2 || s2.status !== "idle" || s2.activeTurn || (s2.pendingPermissions?.length ?? 0) > 0) return { why: "not_idle_after_cancel", cancelled };
    }
    const e = await effects(d.store.session(a.id)?.awtDir ?? null).catch(() => "unknown" as const);
    if (e !== "none") return { why: `effect_${e}`, cancelled };
    return { why: null, cancelled };
  }

  const lockPath = (st: LineageState) => p(`${safeName(st.lineage)}.lock`);
  const lock = (st: LineageState): boolean => {
    const f = lockPath(st);
    mkdirSync(dirname(f), { recursive: true });
    try { closeSync(openSync(f, "wx")); writeFileSync(f, String(d.now())); return true; } catch {}
    try { if (d.now() - statSync(f).mtimeMs > 15 * 60e3) { writeFileSync(f, String(d.now())); return true; } } catch {} // a stale lock from a crashed run
    return false;
  };
  const unlock = (st: LineageState) => { try { rmSync(lockPath(st), { force: true }); } catch {} };

  // ---- R63: the clear --------------------------------------------------------------------------------
  async function clear(a: AgentView, st: LineageState, f: Fired, handoff: string | null, expired: boolean): Promise<void> {
    const paseo = d.paseo(); if (!paseo) return;
    const h = paseo.agents.ref(a.id);
    const kill = f.reason === "killed";
    const gd = await guards(a, st, h, expired, kill);
    if (gd.why) {
      refuse(st, gd.why);
      if (gd.why.startsWith("effect_") && d.now() >= f.at + 2 * g().defer_minutes * 60e3) alarm(st, "effect", `pcic g12: lineage ${st.lineage} cannot clear: an awt effect is in flight or unknown (${gd.why}) for 2 x defer_minutes`);
      return;
    }
    if (!lock(st)) { refuse(st, "locked"); return; }
    busy.add(a.id);
    try {
      const c = g();
      const rec = d.store.session(a.id);
      let ref = handoff, how: "self" | "wip" = handoff ? "self" : "wip";
      if (!ref) ref = await wipRef(a.cwd || rec?.cwd || "", st);
      const extra = { handoff: how, handoff_ref: ref, pending_permissions: gd.cancelled };
      if (kill) {
        endRow(st, "killed", f.by, extra);
        hist(a.id, "g12_killed");
        st.fired = null; st.killed = true; st.n++; st.start = d.now(); st.turns = 0; st.streak = 0;
        save(st);
        try { await h.archive(); } catch { hist(a.id, "g12_archive_failed"); }
        return;
      }
      const next = st.n + 1;
      let seed = "";
      if (c.action === "respawn") {
        const r = await ens(["seed", st.lineage, "--instance", String(next)]);
        seed = r.code === 0 ? r.out : "";
        if (!seed.trim() || Buffer.byteLength(seed) > c.seed_cap_bytes) { // fail safe: no seed, no clear
          f.retryAt = d.now() + 5 * 60e3;
          failed(st, r.code === 0 ? (seed.trim() ? "seed_too_big" : "seed_empty") : `seed_failed:${r.code}`);
          return;
        }
      }
      // pcic's own facts appended after the ens part: awt resume and the permissions cancelled at this clear
      let resume = "";
      if (c.action === "respawn" && rec?.awtDir) { const r = await run(c.awt_bin, ["resume", "--dir", rec.awtDir], { ms: 5000 }); if (r.code === 0) resume = r.out.trim(); }
      const tail = [resume ? `awt resume:\n${resume}` : "", gd.cancelled.length ? `Permissions cancelled at the clear (never answered): ${gd.cancelled.map((x) => x.tool).join(", ")}` : ""].filter(Boolean).join("\n\n");
      const message = tail ? `${seed.trimEnd()}\n\n${tail}\n` : seed;
      // R64: end and start rows before the clear
      endRow(st, f.reason, f.by, extra);
      const nid = instanceId(st.lineage, next);
      row({ event_id: `${nid}:start`, kind: "instance_start", lineage_id: st.lineage, instance_id: nid, prev_instance_id: instanceId(st.lineage, st.n), agent_id: a.id,
        trait_set: st.traitSet, start: new Date(d.now()).toISOString(), action: c.action, seed_sha256: seed ? sha256(seed) : null, seed_bytes: Buffer.byteLength(seed), trait_sha256: null });
      if (f.line !== undefined && !st.acted.includes(f.line)) st.acted.push(f.line);
      const prevN = st.n, prevSession = st.session ?? rec?.sessionId ?? null;
      Object.assign(st, fresh(st.lineage, a.id, next, d.now(), st.traitSet), { streak: st.streak, reqSince: st.reqSince, acted: st.acted.slice(-50), alerted: [], parked: false, prevSession });
      save(st);
      // R63: seeding signal for Sentinel, then /clear, then the seed in the same tick
      const seedFile = join(c.seeding_dir, a.id);
      if (c.action === "respawn") { try { atomicWrite(seedFile, String(d.now() + c.seeding_ms) + "\n"); } catch { d.log("pcic: g12 seeding signal write failed"); } }
      const out = c.action === "respawn" ? await d.sender.turn(a.id, "/clear", c.clear_timeout_s, `${MSG_PREFIX}g12clear-${safeName(nid)}`) : await d.sender.compact(a.id, c.clear_timeout_s, `${MSG_PREFIX}g12compact-${safeName(nid)}`);
      if (out.kind !== "completed") {
        row({ event_id: `${nid}:clear_failed`, kind: "clear_failed", lineage_id: st.lineage, instance_id: nid, prev_instance_id: instanceId(st.lineage, prevN), agent_id: a.id, why: out.kind === "failed" ? out.code : out.kind, at: new Date(d.now()).toISOString() });
        failed(st, "clear_failed");
      } else if (c.action === "respawn") {
        if (await d.sender.say(a.id, message, `${MSG_PREFIX}g12seed-${safeName(nid)}`)) { st.streak = 0; hist(a.id, "g12_respawned", f.reason); }
        else { row({ event_id: `${nid}:seed_send_failed`, kind: "seed_send_failed", lineage_id: st.lineage, instance_id: nid, agent_id: a.id, at: new Date(d.now()).toISOString() }); failed(st, "seed_send_failed"); }
      } else { st.streak = 0; hist(a.id, "g12_compacted", f.reason); }
      if (c.action === "respawn") { try { rmSync(seedFile, { force: true }); } catch {} }
    } finally { save(st); unlock(st); busy.delete(a.id); }
  }

  /** Runs from the sweep: clears whose time has come, and the lost-instance sweep (R64). */
  async function tick(agents: Iterable<AgentView>): Promise<void> {
    if (!on() || !d.paseo()) return;
    for (const a of agents) {
      if (busy.has(a.id)) continue;
      try { await serial(a.id, () => tickOne(a)); } catch { d.log("pcic: g12 tick failed"); }
    }
  }
  async function tickOne(a: AgentView): Promise<void> {
    if (busy.has(a.id)) return;
    const st = load(lineageOf(a));
    if (!st || st.agentId !== a.id || st.killed) return;
    if (await lost(a, st)) { save(st); return; }
    const f = st.fired;
    if (!f || st.parked) { save(st); return; }
    const t = d.now();
    if (f.retryAt && t < f.retryAt) return;
    const expired = t >= f.deadline;
    let handoff: string | null = null;
    const rec = d.store.session(a.id);
    if (f.reason !== "killed") handoff = await handoffSince(rec?.awtDir ?? null, f.at);
    const asked = f.by === "self" || (st.selfAt !== null && st.selfAt >= f.at) || handoff !== null;
    if (!asked && !expired && f.reason !== "killed") return;
    if (f.reason !== "respawn" && f.reason !== "killed") f.by = asked ? "self" : "pcic-forced";
    await clear(a, st, f, handoff, expired);
    save(st);
  }

  /** R64: an instance that ended without a clean end gets its end event when first seen; it counts toward parking (R65). */
  async function lost(a: AgentView, st: LineageState): Promise<boolean> {
    const paseo = d.paseo(); if (!paseo) return false;
    const h = paseo.agents.ref(a.id);
    let s: Snap | null = null;
    try { await h.refresh(); s = h.current(); } catch { return false; }
    let why: string | null = null;
    if (!s) why = "lost:gone";
    else if (s.archivedAt) why = "lost:archived";
    else if (s.status === "error") why = "lost:error";
    else { const rec = d.store.session(a.id); if (st.session && rec?.sessionId && rec.sessionId !== st.session) why = "lost:session_changed"; }
    if (!why || st.lostWhy === why) return false; // one row per loss; a turn end clears the mark
    endRow(st, why, "pcic-forced", { open_tool_calls: null });
    const gone = !s || !!s.archivedAt;
    const rec = d.store.session(a.id);
    Object.assign(st, fresh(st.lineage, a.id, st.n + 1, d.now(), st.traitSet), { streak: st.streak, reqSince: st.reqSince, acted: st.acted, parked: st.parked, alerted: st.alerted, session: gone ? null : rec?.sessionId ?? null, lostWhy: why });
    failed(st, why);
    if (gone) st.killed = true; // an archived or vanished agent starts no further instance
    return gone;
  }

  /** An archive seen by the hook: the open instance ends `lost:archived` unless pcic killed or is clearing it. */
  function archived(a: AgentView): void {
    if (!on() || busy.has(a.id)) return;
    const st = load(lineageOf(a));
    if (!st || st.agentId !== a.id || st.killed) return;
    try { endRow(st, "lost:archived", "pcic-forced", { open_tool_calls: null }); st.killed = true; st.fired = null; save(st); } catch { d.log("pcic: g12 archive row failed"); }
  }

  return { afterTurn, tick, archived, load, enabled: on, busy: (id: string) => busy.has(id) };
}
export type G12 = ReturnType<typeof makeG12>;

/** `pcic compact-me` (R60): the agent's own request, read at its next turn end. Written only by the agent's own process. */
export function writeSelfRequest(home: string, agentId: string, at: number): string {
  const f = join(home, "requests", `${safeName(agentId)}.json`);
  atomicWrite(f, JSON.stringify({ at }));
  return f;
}
export const readLineageLog = (f: string): any[] => { try { return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
