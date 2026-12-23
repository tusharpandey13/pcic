// G12: agents compact themselves, clear-and-respawn (SPEC g12-R58..g12-R75; interface opspecs/platform/ens/plans/G12-clear-respawn-interface.md r3).
// Everything here runs only when config `g12.enabled` is true (default false): with it off, no hook below does anything.
// With `g12.scope` "seats" (the default) it acts only on enrolled seats (labels ens.state=awt and ens/lineage=<goal>.SEAT/r<n>);
// every other agent behaves as if G12 were not there.
// Respawn is `/clear` plus a reseed on the same Paseo agent (option A), so its id, labels, watches and worktree carry over.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { SEEDING_DIR, SENTINEL_DATA, atomicWrite, priceFor, readJson, safeName } from "../server/common.mjs";
import { tailLines, usageSince } from "../server/transcript.mjs";
import { MSG_PREFIX, pcicMessageId } from "../shared/cold-card.js";
import { realTimer, type Handle, type Outcome, type PaseoLike, type Snap, type Timer } from "./send.js";
import type { Store } from "./store.js";
import { G12_NOTICE, G12_SEAT_NOTICE, SEAT_DROP_LINE, SEAT_IDLE_TEXT, SEAT_NO_HANDOFF_LINE, SEAT_OUTSIDE_LINE, type Config } from "./types.js";

export const LINEAGE_LABEL = "ens/lineage";
const PARENT_LABEL = "paseo.parent-agent-id";
export const G12_DEFAULTS = {
  enabled: false, tokens: 300000, wall_minutes: 120, turns: 60, defer_minutes: 15, action: "respawn" as "respawn" | "compact",
  park_after: 3, seed_cap_bytes: 32 * 1024, seeding_ms: 60000, clear_timeout_s: 120, cmd_timeout_ms: 30000,
  ens_bin: "ens", ens_dir: "" as string, awt_bin: "awt", git_bin: "git",
  lineage_log: "" as string, // default $PCIC_HOME/lineage.jsonl
  seeding_dir: SEEDING_DIR, alarm_inbox: join(SENTINEL_DATA, "shared", "alarm-inbox.jsonl"),
  // g12-R67..R75 (enrolled seats)
  scope: "seats" as "seats" | "all", seat_tokens: 180000, appended_cap_bytes: 24 * 1024, seeding_touch_ms: 60000, seed_turn_max_s: 900,
  awt_home: "" as string, // where a seat's handoff file must live; default the agent's awt dir
  sentinel_db: join(SENTINEL_DATA, "state-v2.sqlite"),
  timeline_window: 2000, // r3: timeline entries read to find the seed after the clear
};
export type G12Cfg = typeof G12_DEFAULTS;
const TRIGGER_KEYS = ["tokens", "wall_minutes", "turns", "defer_minutes", "action"] as const;

/** g12-R59: the effective G12 config: defaults, then config.json `g12`, then (for trigger keys only) the lineage's ledger config. */
export function g12Config(cfg: Config, lineage: Record<string, unknown> = {}): G12Cfg {
  const out: Record<string, unknown> = { ...G12_DEFAULTS };
  const own = (cfg.g12 ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(own)) if (k in G12_DEFAULTS && typeof v === typeof (G12_DEFAULTS as any)[k]) out[k] = v;
  for (const k of TRIGGER_KEYS) { const v = lineage[k]; if (k === "action" ? v === "respawn" || v === "compact" : typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v; }
  if (out.scope !== "seats" && out.scope !== "all") out.scope = "seats";
  return out as G12Cfg;
}

/** g12-R67: an enrolled seat: label ens.state=awt and an ens/lineage label of the form <goal>.SEAT/r<n>. */
export const SEAT_LINEAGE = /^([^/#\s]+)\.SEAT\/r\d+$/;
export const isSeat = (labels: Record<string, string> | undefined | null): boolean => !!labels && labels["ens.state"] === "awt" && SEAT_LINEAGE.test(labels[LINEAGE_LABEL] ?? "");
export const seatGoal = (lineage: string): string | null => SEAT_LINEAGE.exec(lineage)?.[1] ?? null;

export interface Fired {
  reason: string; by: string; at: number; deadline: number; notified: boolean; line?: number; retryAt?: number;
  /** g12-R68: a seat's handoff ref counts from here (the start of the turn that ran compact-me; for the idle turn, `at`). */
  winFrom?: number;
  /** g12-R69 guard 1: the turn count when the request was read; a later foreign turn means a message after the safe point. */
  turnSeq?: number;
  /** g12-R69 guard 1: the scheduler's count of foreign turn starts when the request was read (it also sees turns that start while a clear is claimed). */
  foreignSeq?: number;
  /** g12-R70: the idle checkpoint turn is in flight; no tick acts on this request meanwhile. */
  pending?: boolean;
}
/** `wipes` (r4): how often the seed was delivered and then wiped by a later /clear. Each re-send uses a fresh message id (`-w<k>`), because Paseo drops a re-sent id whose receipt is completed. */
export interface SeedPending { nid: string; sha: string; at: number; tries: number; wipes?: number }
const wipeSuffix = (k: number | undefined): string => (k ? `-w${k}` : "");
export interface LineageState {
  lineage: string; agentId: string; n: number; start: number; turns: number; cursor: number; session: string | null; traitSet: string;
  tokens: { input: number; output: number; cache_read: number; cache_write: number }; cost: number; contextTokens: number | null;
  fired: Fired | null; selfAt: number | null; streak: number; parked: boolean; reqSince: number | null; acted: number[]; alerted: string[]; refused: string[];
  killed?: boolean; killedWhy?: string; prevSession?: string | null; parkSeen?: boolean; lostWhy?: string;
  /** g12-R68: the time of the last turn end seen, the fallback start of the next turn's window. */
  lastEnd?: number;
  /** g12-R73: the seed of this instance is saved and not yet delivered (set before /clear, cleared once its turn ran). */
  seedPending?: SeedPending | null;
  /** g12-R70: the idle anchor the seat's idle trigger already ran for (once per anchor). */
  idleAnchor?: number;
  /** g12-R74: this lineage ended because the agent's label moved to a new one. */
  relabelled?: boolean;
  /** g12-R71: the instance whose seat notice was sent. */
  seatNoticed?: number;
  /** G1.CLEAR: ens was unavailable at the last poll; retry the poll once this time has passed (10 min cooldown), even with no new turn end. */
  ensRetryAt?: number;
  /** G1.CLEAR: the handoff window start of the turn on which ens was unavailable (kept for the retry poll). */
  ensWinFrom?: number;
}
export type Effects = (awtDir: string | null) => Promise<"none" | "begun" | "unknown">;
/** Kept for tests that want the fail-safe answer: "unknown" blocks a clear. */
export const effectsStub: Effects = async () => "unknown";
/** g12-R62: rows of `awt list effects --json` -> the clear guard. `begun` (a send in flight) or `unknown` (a person must look) or any unreadable answer blocks; `planned`, `sent`, `dropped` do not. */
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

/** g12-R72: a `~` fence longer than any run of `~` in the content (at least 3), so no content line can close it or forge a heading. */
export const fenceFor = (body: string): string => "~".repeat(Math.max(3, ...[...body.matchAll(/~+/g)].map((m) => m[0].length + 1)));
const fenced = (title: string, body: string) => { const f = fenceFor(body); return `## ${title}\n${f}\n${body.trimEnd() || "none"}\n${f}`; };
/** g12-R72: the Open section of `awt resume` (a heading line starting "Open" up to the next heading), and the rest. */
export function splitOpen(resume: string): { open: string[]; rest: string[] } {
  const lines = resume.split("\n"), open: string[] = [], rest: string[] = [];
  let inOpen = false;
  for (const l of lines) {
    if (/^#{1,6}\s/.test(l) || /^[A-Z][A-Za-z ]{0,30}:\s*$/.test(l)) inOpen = /^(#{1,6}\s+)?Open\b/.test(l);
    (inOpen ? open : rest).push(l);
  }
  return { open, rest };
}
/**
 * g12-R72: pcic's own appended part of a seat seed: `## awt resume` (Open notes first) and `## Derived (watches, children)`, each fenced,
 * at most `cap` bytes in all. Cut order: the rest of awt resume from its end, then the derived block from its end, then the Open notes.
 */
export function composeAppended(resume: string, derived: string[], cap: number): string {
  const { open, rest } = splitOpen(resume.trim());
  const keep = { rest: rest.slice(), derived: derived.slice(), open: open.slice() };
  let cut = 0;
  const render = () => {
    const r = [...keep.open, ...keep.rest].join("\n").trim();
    const note = cut ? `\n…[pcic cut ${cut} lines to fit ${Math.round(cap / 1024)} KiB]` : "";
    return `${fenced("awt resume", r || "none")}\n\n${fenced("Derived (watches, children)", keep.derived.join("\n"))}${note}\n`;
  };
  let out = render();
  for (const k of ["rest", "derived", "open"] as const) {
    while (Buffer.byteLength(out) > cap && keep[k].length) {
      let excess = Buffer.byteLength(out) - cap; // drop lines worth the excess at once, then measure again
      while (excess > 0 && keep[k].length) { excess -= Buffer.byteLength(keep[k].pop() as string) + 1; cut++; }
      out = render();
    }
  }
  return Buffer.byteLength(out) > cap ? Buffer.from(out).subarray(0, cap).toString("utf8") : out;
}

/** G1.SEEDCAP: a seed over `cap` bytes keeps its leading lines (the cut rule of composeAppended: from the end) and ends with a `[cut: ...]` line. */
export function cutSeed(seed: string, cap: number): string {
  if (Buffer.byteLength(seed) <= cap) return seed;
  const lines = seed.trimEnd().split("\n");
  let cut = 0;
  const render = () => `${lines.join("\n")}\n[cut: ${cut} lines to fit ${Math.round(cap / 1024)} KiB]\n`;
  let out = render();
  while (Buffer.byteLength(out) > cap && lines.length > 1) { cut++; lines.pop(); out = render(); }
  return Buffer.byteLength(out) > cap ? Buffer.from(out).subarray(0, cap).toString("utf8") : out;
}

export interface G12Deps {
  home: string; env: NodeJS.ProcessEnv; now: () => number; cfg: () => Config; store: Store; log: (m: string) => void;
  paseo: () => PaseoLike | null;
  sender: {
    turn(id: string, text: string, s: number, messageId?: string): Promise<Outcome>; say(id: string, text: string, messageId?: string): Promise<boolean>; compact(id: string, s: number, messageId?: string): Promise<Outcome>;
    queueTurn?(id: string, text: string, s: number, messageId: string): Promise<Outcome>;
  };
  effects?: Effects;
  timer?: Timer;
  /** g12-R70: the scheduler marks the next turn of this agent as pcic's own (its anchor does not move, the cost after-turn step is skipped). */
  markOwn?: (agentId: string) => void;
  /** r2 D5: undo one markOwn whose turn never started (the idle send failed or timed out). */
  unmarkOwn?: (agentId: string) => void;
  /** g12-R70: the seat's idle turn ran and G12 refused: the cost idle job for this anchor sends no second checkpoint turn. */
  idleRefused?: (agentId: string, anchor: number) => void;
  /** G12.P7L r2: a settled records turn already covers this compaction (the cost latch): the seat's idle turn is not sent again. */
  recordsLatched?: (agentId: string) => boolean;
  /** G12 cleared (or compacted) the agent: the cost size log names the drop `g12`, not `manual`. */
  cleared?: (agentId: string) => void;
}
interface Run { code: number; out: string; err?: string }
interface AgentView { id: string; cwd: string; labels: Record<string, string>; job: unknown; state: string; turnStart: number | null; anchor?: number; g12TurnStart?: number | null; foreignSeq?: number }
interface SeatFacts { ens: any; notes: any[]; children: { id: string; title: string }[]; prevAgent: string | null }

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
const kfmt = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
const OPEN_ITEM = new Set(["queued", "sent"]);
const TAP_KIND = new Set(["identity", "root_host"]);
const SENTINEL_TERMINAL = "'met','missed','exhausted','cancelled','dropped','replaced','orphaned','failed','sent','done'";

export function makeG12(d: G12Deps) {
  const busy = new Set<string>(); // agent ids with a clear (or its seed turn) in flight in this process
  const idling = new Set<string>(); // g12-R70: agent ids whose idle checkpoint turn is in flight
  const bg = new Set<Promise<void>>();
  const timer = d.timer ?? realTimer;
  const track = (p: Promise<void>) => { const q = p.catch(() => d.log("pcic: g12 background step failed")).finally(() => bg.delete(q)); bg.add(q); return q; };
  const p = (...a: string[]) => join(d.home, "lineages", ...a);
  const g = (extra: Record<string, unknown> = {}) => g12Config(d.cfg(), extra);
  const on = () => d.cfg().enabled && d.cfg().g12?.enabled === true; // `enabled: false` still turns everything off (R2)
  const scoped = (a: { labels?: Record<string, string> }) => g().scope === "all" || isSeat(a.labels); // g12-R67
  const logPath = () => g().lineage_log || join(d.home, "lineage.jsonl");

  const run = (bin: string, args: string[], o: { cwd?: string; ms?: number; env?: NodeJS.ProcessEnv } = {}): Promise<Run> => new Promise((ok) => {
    try {
      const c = execFile(bin, args, { cwd: o.cwd, env: o.env ?? d.env, timeout: o.ms ?? g().cmd_timeout_ms, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
        (err, out, se) => ok({ code: err ? (typeof (err as any).code === "number" ? (err as any).code : 1) : 0, out: String(out ?? ""), err: String(se ?? "").slice(0, 4096) }));
      c.stdin?.end();
    } catch { ok({ code: 127, out: "" }); }
  });
  const ens = (args: string[]) => { const c = g(); return run(c.ens_bin, c.ens_dir ? [...args, "--dir", c.ens_dir] : args); };
  const json = (r: Run): any => { if (r.code !== 0) return null; try { return JSON.parse(r.out); } catch { return null; } };
  // g12-R62: `AWT_DIR=<dir> awt list effects --json` (read-only; about 280 ms on the box). No awt dir, a failed call or bad output is "unknown", which blocks.
  const realEffects: Effects = async (awtDir) => {
    if (!awtDir) return "unknown";
    return effectsVerdict(json(await run(g().awt_bin, ["list", "effects", "--json"], { ms: 5000, env: { ...d.env, AWT_DIR: awtDir } })));
  };
  const effects = d.effects ?? realEffects;

  // ---- state (g12-R59: the instance counter lives in $PCIC_HOME/lineages/) ----------------------------
  const load = (lineage: string): LineageState | null => readJson(p(`${safeName(lineage)}.json`));
  const save = (st: LineageState) => atomicWrite(p(`${safeName(st.lineage)}.json`), JSON.stringify(st));
  const seedPath = (st: LineageState) => p(`${safeName(st.lineage)}.seed`);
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
  const hist = (agent: string, event: string, reason?: string, extra: Record<string, unknown> = {}) => d.store.hist({ agent, event, reason, ...extra });
  const alarm = (st: LineageState, key: string, text: string) => {
    if (st.alerted.includes(key)) return;
    st.alerted.push(key);
    try { const f = g().alarm_inbox; mkdirSync(dirname(f), { recursive: true }); appendFileSync(f, JSON.stringify({ ts: d.now(), source: "pcic-g12", key: `g12:${st.lineage}:${key}`, state: "open", text }) + "\n"); } catch { d.log("pcic: g12 alarm write failed"); }
  };
  // G1.CLEAR: a refusal is loud. ens_unavailable and idle:effect_* go to the Sentinel alarm inbox (the existing alarm()), once per 6 h bucket, naming the fix.
  const REFUSE_FIX = (why: string): string => why === "ens_unavailable"
    ? "append TaskAdded <G>.SEAT and TaskStarted <G>.SEAT/r<n> runner=seat brief=<path in ENS_DIR>"
    : "awt dir/awt writes unavailable, see CH-20261223-7";
  const refuse = (st: LineageState, why: string) => {
    if (!st.refused.includes(why)) { st.refused.push(why); hist(st.agentId, "g12_refused", why); }
    if (why === "ens_unavailable" || why.startsWith("idle:effect_")) alarm(st, `refused:${why}:${Math.floor(d.now() / (6 * 3600e3))}`, `pcic g12: seat ${st.lineage} (agent ${st.agentId}) cannot clear: ${why}. Fix: ${REFUSE_FIX(why)}`);
  };

  // ---- g12-R58: per-turn sums ---------------------------------------------------------------------------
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
  const failed = (st: LineageState, kind: string) => { // g12-R65: consecutive platform failures park the lineage
    st.streak++;
    hist(st.agentId, "g12_failed", kind);
    if (st.streak >= g().park_after && !st.parked) {
      st.parked = true; st.fired = null;
      row({ event_id: `${st.lineage}:parked:${d.now()}`, kind: "lineage_parked", lineage_id: st.lineage, agent_id: st.agentId, after: st.streak, last: kind, at: new Date(d.now()).toISOString() });
      alarm(st, "parked", `pcic g12: lineage ${st.lineage} parked after ${st.streak} failures in a row (last ${kind}); ens resume-clear --unpark lifts it`);
    }
  };

  // ---- g12-R60: triggers, polled once per turn end -------------------------------------------------------
  // A turn end and a sweep never interleave on one agent: each reads, changes and writes the lineage file in turn.
  const chains = new Map<string, Promise<void>>();
  function serial(id: string, fn: () => Promise<void>): Promise<void> {
    const q = (chains.get(id) ?? Promise.resolve()).then(fn);
    const tail = q.catch(() => {});
    chains.set(id, tail);
    void tail.then(() => { if (chains.get(id) === tail) chains.delete(id); });
    return q;
  }
  // a turn end that arrives during pcic's own /clear (busy) returns at once, so the clear never waits on itself
  const afterTurn = (a: AgentView, snap: Snap | null): Promise<void> => (!on() || busy.has(a.id) || !scoped(a) ? Promise.resolve() : serial(a.id, () => turnEnd(a, snap)));

  /** g12-R74: the agent's label moved to a new lineage: the old lineage's open instance ends `relabelled`, once. */
  function relabel(a: AgentView, lineage: string) {
    const idx = p("agents", `${safeName(a.id)}.json`);
    const was = readJson(idx)?.lineage;
    if (was === lineage) return;
    if (typeof was === "string") {
      const old = load(was);
      if (old && old.agentId === a.id && !old.killed) {
        endRow(old, "relabelled", "self", { next_lineage: lineage });
        old.killed = true; old.killedWhy = "relabelled"; old.relabelled = true; old.fired = null; save(old);
        hist(a.id, "g12_relabelled");
      }
    }
    atomicWrite(idx, JSON.stringify({ lineage }));
  }

  /** G1.REVIVE: killed only by an archive (`killedWhy`, or for state written before it the last lineage row) and the agent is live now. */
  async function revivable(a: AgentView, st: LineageState): Promise<boolean> {
    if (st.relabelled) return false;
    let why = st.killedWhy;
    if (why === undefined) { const last = readLineageLog(logPath()).filter((x) => x.kind === "instance_end" && x.lineage_id === st.lineage).pop(); why = last?.reason === "lost:archived" ? "archived" : "other"; }
    if (why !== "archived") return false;
    const paseo = d.paseo(); if (!paseo) return false;
    try { const h = paseo.agents.ref(a.id); await h.refresh(); const s = h.current(); return !!s && !s.archivedAt; } catch { return false; }
  }

  async function turnEnd(a: AgentView, snap: Snap | null): Promise<void> {
    if (busy.has(a.id)) return;
    const lineage = lineageOf(a);
    if (!isEnsLineage(lineage)) noteNonEns(a.id, lineage);
    const t = d.now();
    let st = load(lineage);
    if (!st) st = fresh(lineage, a.id, 0, t); // #0 is written lazily on the first event
    if (st.agentId !== a.id) { hist(a.id, "g12_skipped", "lineage_other_agent"); return; }
    if (isSeat(a.labels)) relabel(a, lineage);
    if (st.killed) {
      // G1.REVIVE: a lineage ended only by an archive is live again once its agent runs a turn (archive then unarchive or revive).
      // Any other end (pcic kill, relabel, vanished) stays dead; a skipped request is logged and left unread.
      if (!(await revivable(a, st))) {
        if (existsSync(join(d.home, "requests", `${safeName(a.id)}.json`))) hist(a.id, "g12_skipped", "killed");
        return;
      }
      const old = st;
      st = Object.assign(fresh(lineage, a.id, old.n + 1, t, old.traitSet), { streak: old.streak, reqSince: old.reqSince, acted: old.acted, parked: old.parked, alerted: old.alerted });
      hist(a.id, "g12_revived", "archived_undone");
    }
    st.turns++; st.lostWhy = undefined;
    try { await account(st); } catch {}
    const used = Number(snap?.lastUsage?.contextWindowUsedTokens);
    st.contextTokens = Number.isFinite(used) && used > 0 ? used : d.store.session(a.id)?.contextTokens ?? st.contextTokens;
    await poll(a, st);
    st.lastEnd = t;
    save(st);
  }

  /** The agent's own request (`pcic compact-me`), renamed to `.used` when read. Returns its time, or null. */
  function takeRequest(a: AgentView): number | null {
    const f = join(d.home, "requests", `${safeName(a.id)}.json`);
    const req = readJson(f);
    if (!req || !Number.isFinite(req.at)) return null;
    try { renameSync(f, join(d.home, "requests", `${safeName(a.id)}.used`)); } catch {}
    return req.at;
  }

  async function poll(a: AgentView, st: LineageState) {
    const seat = isSeat(a.labels);
    const show = json(await ens(["lineage", "show", st.lineage, "--json"]));
    if (!show || typeof show !== "object") { refuse(st, "ens_unavailable"); st.ensRetryAt = d.now() + 10 * 60e3; st.ensWinFrom ??= a.g12TurnStart ?? st.lastEnd ?? undefined; return; } // fail safe: no ens, no trigger; the sweep polls again after 10 min (a refusal is not sticky)
    st.ensRetryAt = undefined;
    if (show.parked) { st.parked = true; st.parkSeen = true; return; }
    if (st.parked) { // g12-R65: lifted only once the ledger showed the park and then no longer does (ens resume-clear --unpark)
      if (!st.parkSeen) return;
      st.parked = false; st.parkSeen = false; st.streak = 0; hist(a.id, "g12_unparked");
    }
    const c = g(show.config ?? {});
    if (seat) { // g12-R71: a seat's token line; the ledger's own value still wins
      const own = (d.cfg().g12 ?? {}) as Record<string, unknown>;
      c.tokens = typeof show.config?.tokens === "number" && show.config.tokens > 0 ? show.config.tokens : typeof own.seat_tokens === "number" ? own.seat_tokens : G12_DEFAULTS.seat_tokens;
    }
    const t = d.now();
    // explicit requests from the ledger: act once per request line (g12-R64)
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
    const reqAt = takeRequest(a);
    if (reqAt !== null) {
      st.selfAt = reqAt;
      if (!st.fired) st.fired = { reason: "request", by: "self", at: t, deadline: t, notified: true };
      // g12-R68: for a seat the handoff ref counts from the start of this turn (kept apart from the scheduler's turnStart, which is nulled)
      if (seat) Object.assign(st.fired, { winFrom: a.g12TurnStart ?? st.ensWinFrom ?? st.lastEnd ?? reqAt, turnSeq: st.turns, foreignSeq: a.foreignSeq });
      st.ensWinFrom = undefined;
    }
    if (!st.fired && !show.paused) {
      // g12-R71: a seat is a standing run: only its token line fires; the wall and turn limits are for task runs
      const why = st.contextTokens !== null && st.contextTokens >= c.tokens ? "tokens" : seat ? null : t - st.start >= c.wall_minutes * 60e3 ? "wall" : st.turns >= c.turns ? "turns" : null;
      if (why) st.fired = { reason: why, by: "pcic-forced", at: t, deadline: t + c.defer_minutes * 60e3, notified: false };
    }
    if (st.fired && !st.fired.notified && seat && st.seatNoticed === st.n) st.fired.notified = true; // g12-R71: one seat notice per instance, however often a request is dropped
    if (st.fired && !st.fired.notified) {
      st.fired.notified = true;
      if (seat) st.seatNoticed = st.n;
      const text = seat
        ? G12_SEAT_NOTICE.replace("{why}", st.fired.reason === "tokens" ? `context ${kfmt(c.tokens)}` : st.fired.reason === "respawn" ? "a respawn request" : `the ${st.fired.reason} limit`).replace("{hard}", kfmt(d.cfg().seatHardTokens ?? 220000))
        : G12_NOTICE.replace("{why}", st.fired.reason === "respawn" ? "A respawn request" : `The ${st.fired.reason} limit`).replaceAll("{min}", String(c.defer_minutes));
      hist(a.id, "g12_notice", st.fired.reason);
      if (!(await d.sender.say(a.id, text, `${MSG_PREFIX}g12notice-${safeName(instanceId(st.lineage, st.n))}`))) hist(a.id, "g12_notice_failed");
    }
  }

  // ---- g12-R61: handoff ref written by the agent after the request ---------------------------------------
  async function handoffSince(awtDir: string | null, since: number): Promise<string | null> {
    if (!awtDir) return null;
    const refs = json(await run(g().awt_bin, ["list", "refs", "--json", "--dir", awtDir], { ms: 5000 }));
    if (!Array.isArray(refs)) return null;
    let best: { at: number; target: string } | null = null;
    for (const r of refs) { const at = Date.parse(r?.ts ?? ""); if (r?.kind === "handoff" && typeof r.target === "string" && at >= since && (!best || at > best.at)) best = { at, target: r.target }; }
    return best?.target ?? null;
  }
  /** g12-R61: the wip path. `git stash create` writes a commit without touching the branch, index or files; a clean tree gives HEAD. */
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

  // ---- g12-R69: the seat facts the guards and the derived block read (all read-only) ---------------------
  async function seatFacts(a: AgentView, st: LineageState): Promise<SeatFacts | { why: string }> {
    const awtDir = d.store.session(a.id)?.awtDir ?? null;
    if (!awtDir) return { why: "awt_unknown" };
    const notes = json(await run(g().awt_bin, ["list", "notes", "--json", "--dir", awtDir], { ms: 5000 }));
    if (!Array.isArray(notes)) return { why: "awt_notes_unknown" }; // a broken or missing node never seeds (chaos 7)
    const state = json(await ens(["state", "--json"]));
    if (!state || typeof state !== "object") return { why: "ens_state_unknown" };
    const children: { id: string; title: string }[] = [];
    try {
      const list = await (d.paseo() as PaseoLike).agents.list();
      for (const e of list.entries as any[]) {
        const s = e?.agent ?? e;
        if (!s?.id || s.archivedAt || s.id === a.id) continue;
        if (s.labels?.[PARENT_LABEL] === a.id || s.parentAgentId === a.id) children.push({ id: String(s.id), title: String(s.title ?? s.labels?.["ens.task"] ?? "") });
      }
    } catch { return { why: "children_unknown" }; }
    const run0 = state.runs?.[st.lineage];
    const prevAgent = typeof run0?.prev_agent === "string" ? run0.prev_agent : a.labels["ens.prev-agent"] || null;
    return { ens: state, notes, children, prevAgent };
  }
  const openNotes = (f: SeatFacts, kind: string) => f.notes.filter((n) => n && (n.open === true || n.state === "open") && n.kind === kind).map((n) => String(n.text ?? n.body ?? ""));
  /** g12-R69 guard 5: an owner tap out: an open ledger owner item of the tap kind for the seat's goal, or an open wait note naming a tap. */
  function tapOut(f: SeatFacts, goal: string | null): string | null {
    for (const it of Object.values(f.ens.items ?? {}) as any[]) {
      if (it && OPEN_ITEM.has(it.state) && (TAP_KIND.has(it.kind) || TAP_KIND.has(it.class)) && goal !== null && it.goal === goal) return String(it.id);
    }
    const w = openNotes(f, "wait").find((t) => /\btaps?\b/i.test(t));
    return w !== undefined ? "wait-note" : null;
  }
  /** g12-R69 guard 2: a non-archived child that is in no open `child` note and in no ledger run under the seat's goal. */
  function unaccounted(f: SeatFacts, goal: string | null): string | null {
    const notes = openNotes(f, "child");
    for (const c of f.children) {
      if (notes.some((t) => t.includes(c.id) || t.includes(c.id.slice(0, 8)))) continue;
      const runOk = Object.values(f.ens.runs ?? {}).some((r: any) => r?.agent === c.id && goal !== null && f.ens.tasks?.[r.task]?.goal === goal);
      if (!runOk) return c.id;
    }
    return null;
  }
  /** g12-R72: Sentinel's open watches and timed wakes owned by these agents, read-only. Null when the database cannot be read. */
  function sentinelWatches(ids: string[]): { id: string; name: string; owner: string; at: number | null }[] | null {
    const mod = (process as any).getBuiltinModule?.("node:sqlite");
    if (!mod || !ids.length) return mod ? [] : null;
    let db: any = null;
    try {
      db = new mod.DatabaseSync(g().sentinel_db, { readOnly: true });
      const q = ids.map(() => "?").join(",");
      const ex = db.prepare(`SELECT id, name, owner, deadline_ms AS at FROM expectations WHERE owner IN (${q}) AND status NOT IN (${SENTINEL_TERMINAL})`).all(...ids);
      let tm: any[] = [];
      try { tm = db.prepare(`SELECT id, name, caller AS owner, at_ms AS at FROM timed WHERE caller IN (${q}) AND status NOT IN (${SENTINEL_TERMINAL})`).all(...ids); } catch {}
      return [...ex, ...tm].map((r: any) => ({ id: String(r.id), name: String(r.name ?? ""), owner: String(r.owner), at: typeof r.at === "number" ? r.at : null }));
    } catch { return null; } finally { try { db?.close(); } catch {} }
  }
  /** g12-R72: the derived block lines: watches of the current and previous agent id (a watch with no open note is marked), and the Paseo children. */
  function derived(a: AgentView, f: SeatFacts): string[] {
    const ids = [a.id, ...(f.prevAgent && f.prevAgent !== a.id ? [f.prevAgent] : [])];
    const ws = sentinelWatches(ids);
    const notes = openNotes(f, "watch");
    const out: string[] = [];
    if (ws === null) out.push("watches: unavailable (Sentinel state not readable)");
    else if (!ws.length) out.push("watches: none");
    else for (const w of ws) {
      const why = notes.some((t) => t.includes(w.id) || (w.name && t.includes(w.name))) ? "" : " · reason not recorded";
      const prev = w.owner !== a.id ? ` · set by the previous agent ${w.owner}: re-arm needed` : "";
      out.push(`watch ${w.id} ${w.name}${w.at ? ` · due ${new Date(w.at).toISOString()}` : ""}${prev}${why}`);
    }
    if (!f.children.length) out.push("children: none");
    else for (const c of f.children) out.push(`child ${c.id}${c.title ? ` · ${c.title}` : ""}`);
    return out;
  }

  // ---- g12-R62, g12-R69: guards ------------------------------------------------------------------------
  async function guards(a: AgentView, st: LineageState, h: Handle, expired: boolean, kill: boolean): Promise<{ why: string | null; cancelled: { tool: string; action: string }[]; facts?: SeatFacts }> {
    const cancelled: { tool: string; action: string }[] = [];
    const seat = isSeat(a.labels);
    try { await h.refresh(); } catch { return { why: "not_idle", cancelled }; }
    const s = h.current();
    if (!s) return { why: "gone", cancelled };
    if (s.archivedAt) return { why: "archived", cancelled };
    // g12-R69 guard 4: a seat never has a permission cancelled; a pending one always refuses (an owner's open question stays open)
    if (seat && (s.pendingPermissions?.length ?? 0) > 0) return { why: "pending_permission", cancelled };
    if ((s.status !== "idle" && s.status !== "closed") || s.activeTurn || a.turnStart !== null) {
      if (!(s.pendingPermissions?.length && expired)) return { why: "not_idle", cancelled };
    }
    if ((Number(s.backgroundWork?.count) || 0) > 0) return { why: "background_work", cancelled };
    // g12-R69 guard 5: background work still running (a tap job waiting on the owner's phone) refuses a seat
    if (seat && (Number(s.backgroundWork?.runningCount) || 0) > 0) return { why: "background_work_running", cancelled };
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
    if (seat && !kill) {
      const f = await seatFacts(a, st);
      if ("why" in f) return { why: f.why, cancelled };
      const goal = seatGoal(st.lineage);
      const tap = tapOut(f, goal);
      if (tap) return { why: `owner_tap:${tap}`, cancelled };
      const child = unaccounted(f, goal);
      if (child) return { why: `child_unaccounted:${child}`, cancelled };
      // guard 3: a watch with no open watch note does not refuse; it is listed in the derived block
      return { why: null, cancelled, facts: f };
    }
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

  // ---- g12-R73: the seeding signal and the seed turn ---------------------------------------------------------
  const seedingFile = (id: string) => join(g().seeding_dir, id);
  const signal = (id: string, until: number) => { try { atomicWrite(seedingFile(id), String(until) + "\n"); } catch { d.log("pcic: g12 seeding signal write failed"); } };
  /**
   * Waits for the seed turn, touching the seeding signal at least every `seeding_touch_ms` (Sentinel holds wakes for 120 s from each
   * new mtime), and removes the signal when the turn has ended. `seed_turn_max_s` caps the wait.
   */
  async function holdWhile(id: string, turn: Promise<Outcome>): Promise<Outcome> {
    const c = g();
    const box: { o: Outcome | null } = { o: null };
    const done = turn.then((o) => { box.o = o; return o; });
    const t0 = d.now();
    try {
      for (;;) {
        const tk = timer(c.seeding_touch_ms);
        await Promise.race([done, tk.promise]);
        tk.cancel();
        if (box.o) return box.o;
        if (d.now() - t0 >= c.seed_turn_max_s * 1000) return { kind: "timeout" };
        signal(id, d.now() + 2 * c.seeding_touch_ms);
      }
    } finally { try { rmSync(seedingFile(id), { force: true }); } catch {} }
  }
  const TIMELINE_READ_MS = 30000;
  /** r5: one alarm per instance when the timeline could not be read while checking the seed. */
  const unreadable = (st: LineageState, nid: string) => alarm(st, `seed_unreadable:${nid}`, `pcic g12: the timeline of the agent could not be read while checking the seed of ${nid}; pcic sends nothing and retries on the next tick`);
  /** Sends the saved seed (queued behind `/clear` when `clearP` is given) and settles `seedPending` once its turn ran. Holds `busy` until then. */
  function deliver(a: AgentView, st: LineageState, text: string, nid: string, clearP: Promise<Outcome> | null, f: Fired | null): Promise<void> {
    const c = g();
    const mid = `${MSG_PREFIX}g12seed-${safeName(nid)}${wipeSuffix(st.seedPending?.wipes)}`;
    const seedP = d.sender.queueTurn ? d.sender.queueTurn(a.id, text, c.seed_turn_max_s, mid) : d.sender.say(a.id, text, mid).then((ok): Outcome => (ok ? { kind: "completed" } : { kind: "send_failed" }));
    let place: "first" | "not_first" | "absent" | "unknown" = "first";
    return (async () => {
      try {
        if (clearP) {
          const out = await clearP;
          if (out.kind !== "completed") {
            // r2 D2: a /clear that timed out or reported failure may still have run, and nothing here can prove it did not. The seed is
            // never withdrawn and seedPending is kept until the seed turn ran: a seed on an uncleared context costs tokens, a cleared seat
            // with no seed loses its state.
            row({ event_id: `${nid}:clear_unconfirmed`, kind: "clear_unconfirmed", lineage_id: st.lineage, instance_id: nid, prev_instance_id: instanceId(st.lineage, st.n - 1), agent_id: a.id, why: out.kind === "failed" ? out.code : out.kind, at: new Date(d.now()).toISOString() });
            hist(a.id, "g12_clear_unconfirmed", out.kind);
          }
          signal(a.id, d.now() + 2 * c.seeding_touch_ms); // rewritten after /clear: the hold now runs from here
        }
        const out = await holdWhile(a.id, seedP);
        if (out.kind === "timeout") { // r2 N1: the seed turn may still be running; resend() looks for it in the timeline before sending again
          row({ event_id: `${nid}:seed_turn_timeout:${d.now()}`, kind: "seed_turn_timeout", lineage_id: st.lineage, instance_id: nid, agent_id: a.id, at: new Date(d.now()).toISOString() });
          hist(a.id, "g12_seed_turn_timeout", nid);
        } else if (out.kind === "send_failed") {
          row({ event_id: `${nid}:seed_send_failed:${st.seedPending?.tries ?? 0}`, kind: "seed_send_failed", lineage_id: st.lineage, instance_id: nid, agent_id: a.id, at: new Date(d.now()).toISOString() });
          if (st.seedPending) st.seedPending.tries++;
          failed(st, "seed_send_failed"); // seedPending stays: the next tick re-sends it, byte for byte, under the same message id
        } else if ((place = await seedPlace(a.id, nid, mid, text)) === "unknown") {
          // r5: the timeline could not be read. That is not a wipe: no count, no failed(), no send; seedPending stays and resend() reads again next tick.
          unreadable(st, nid);
        } else if (place !== "first") {
          // r3: the seed must be the first user message after the clear. Paseo 0.20.1 does not order two sends from one client
          // (websocket-server.js dispatches each without awaiting the one before), so the seed can land before /clear (and be wiped) or
          // behind another message. Keep seedPending: the next tick re-sends it when it is not in the cleared session.
          // r4: "absent" here means the seed turn ran and its text is not after the clear: it was wiped. Paseo 0.20.1 drops a re-sent
          // message id once its receipt is completed, so the re-send gets a fresh id (-w<k>); the wipe counts toward parking, and the
          // alarm key is per instance and wipe count (never per tick).
          // r5: a wipe is counted only when the seed's own turn completed (its run result) and the readable timeline still lacks it after
          // the clear: seen, then wiped. A seed that is merely queued or not yet dispatched never completed, so it never gets a fresh id.
          const wiped = place === "absent" && out.kind === "completed" && !!st.seedPending;
          if (wiped && st.seedPending) st.seedPending.wipes = (st.seedPending.wipes ?? 0) + 1;
          const k = st.seedPending?.wipes ?? 0;
          row({ event_id: `${nid}:seed_alarm:not_first:${wiped ? "w" + k : place}`, kind: "seed_alarm", event: "seed_alarm", lineage_id: st.lineage, lineage: st.lineage, instance: nid, agent_id: a.id, line: "pcic: the seed is not the first user message after /clear", at: new Date(d.now()).toISOString() });
          alarm(st, `seed_not_first:${nid}:${wiped ? "w" + k : place}`, `pcic g12: the seed of ${nid} was not the first message of the cleared session; pcic re-checks and re-sends it if it is missing`);
          if (wiped) failed(st, "seed_wiped");
        } else {
          st.seedPending = null; st.streak = 0;
          hist(a.id, "g12_respawned", f?.reason ?? "resend");
          // G1.CLEAR measurement: the context after the seed turn, the first turn of the new instance; over 80K is flagged
          try {
            const h2 = d.paseo()?.agents.ref(a.id);
            if (h2) { await h2.refresh(); const used = Number(h2.current()?.lastUsage?.contextWindowUsedTokens); if (Number.isFinite(used) && used > 0) hist(a.id, "g12_after", used > 80000 ? "over_80k" : undefined, { lineage: st.lineage, tokens_after_first_turn: used }); }
          } catch { /* measurement only */ }
        }
      } finally { save(st); unlock(st); busy.delete(a.id); }
    })();
  }

  // ---- g12-R63, g12-R72: the clear --------------------------------------------------------------------------
  async function clear(a: AgentView, st: LineageState, f: Fired, handoff: string | null, expired: boolean): Promise<void> {
    const paseo = d.paseo(); if (!paseo) return;
    const h = paseo.agents.ref(a.id);
    const kill = f.reason === "killed";
    const seat = isSeat(a.labels);
    // The claim comes before the guards' awaits: while it is held the cost path's check() answers not_idle, so no forced or planned
    // job can start in the gap; a job that started before it is seen by the re-check after the last await.
    busy.add(a.id);
    let handed = false; // true once deliver() owns busy and the lock
    let locked = false;
    try {
      let gd = await guards(a, st, h, expired, kill);
      if (!gd.why && (a.job || a.state === "checkpoint" || a.state === "compact" || a.state === "queued")) gd = { ...gd, why: "pcic_job" };
      if (!gd.why && seat && !kill && messageAfter(a, st, f)) { refuse(st, "message_after_safe_point"); dropRequest(st, "message_after_safe_point", SEAT_DROP_LINE); return; } // a turn during the guards
      if (gd.why) {
        refuse(st, gd.why);
        if (gd.why.startsWith("effect_") && d.now() >= f.at + 2 * g().defer_minutes * 60e3) alarm(st, "effect", `pcic g12: lineage ${st.lineage} cannot clear: an awt effect is in flight or unknown (${gd.why}) for 2 x defer_minutes`);
        if (seat && !kill && f.by === "self") dropRequest(st, gd.why); // a seat's request is never carried to a later sweep
        return;
      }
      if (!lock(st)) { refuse(st, "locked"); if (seat && f.by === "self") dropRequest(st, "locked"); return; } // r2 D6: a seat's request is never carried
      locked = true;
      const c = g();
      const rec = d.store.session(a.id);
      let ref = handoff, how: "self" | "wip" = handoff ? "self" : "wip";
      if (!ref && !seat) ref = await wipRef(a.cwd || rec?.cwd || "", st); // g12-R68: a seat has no git-stash fallback
      const extra = { handoff: how, handoff_ref: ref, pending_permissions: gd.cancelled };
      if (kill) {
        endRow(st, "killed", f.by, extra);
        hist(a.id, "g12_killed");
        st.fired = null; st.killed = true; st.killedWhy = "killed"; st.n++; st.start = d.now(); st.turns = 0; st.streak = 0;
        save(st);
        try { await h.archive(); } catch { hist(a.id, "g12_archive_failed"); }
        return;
      }
      const next = st.n + 1;
      let seed = "";
      if (c.action === "respawn") {
        // g12-R72: the seed is composed before anything changes; a seat passes this instance's handoff file
        const r = await ens(["seed", st.lineage, "--instance", String(next), ...(seat && handoff ? ["--handoff", handoff] : [])]);
        seed = r.code === 0 ? r.out : "";
        // g12-R72: ens flags a secret it kept out of the seed on stderr; each flag line goes to the lineage log verbatim (it never holds the secret)
        (r.err ?? "").split("\n").filter((l) => l.startsWith("ens: alarm secret-in-seed ")).forEach((line, i) =>
          row({ event_id: `${instanceId(st.lineage, next)}:seed_alarm:${d.now()}:${i}`, kind: "seed_alarm", event: "seed_alarm", lineage_id: st.lineage, lineage: st.lineage, instance: instanceId(st.lineage, next), agent_id: a.id, line, at: new Date(d.now()).toISOString() }));
        const nidSeed = instanceId(st.lineage, next);
        if (r.code === 0 && Buffer.byteLength(seed) > c.seed_cap_bytes) { // G1.SEEDCAP: too big is loud and cut, not a refusal
          alarm(st, `seed_too_big:${nidSeed}`, `pcic g12: the seed of ${nidSeed} is ${Buffer.byteLength(seed)} bytes, over the ${c.seed_cap_bytes} cap; it was cut with a [cut: ...] line`);
          seed = cutSeed(seed, c.seed_cap_bytes);
        }
        if (!seed.trim()) { // fail safe: no seed, no clear, the context is kept
          f.retryAt = d.now() + 5 * 60e3;
          if (r.code !== 0) refuse(st, `seed_exit_${r.code}`);
          else alarm(st, `seed_empty:${nidSeed}`, `pcic g12: the seed of ${nidSeed} is empty; no clear, the context is kept`);
          failed(st, r.code === 0 ? "seed_empty" : `seed_failed:${r.code}`);
          return;
        }
      }
      // pcic's own facts appended after the ens part
      let resume = "";
      if (c.action === "respawn" && rec?.awtDir) { const r = await run(c.awt_bin, ["resume", "--dir", rec.awtDir], { ms: 5000 }); if (r.code === 0) resume = r.out.trim(); }
      let message: string;
      if (seat) message = `${seed.trimEnd()}\n\n${composeAppended(resume, gd.facts ? derived(a, gd.facts) : [], c.appended_cap_bytes)}`;
      else {
        const tail = [resume ? `awt resume:\n${resume}` : "", gd.cancelled.length ? `Permissions cancelled at the clear (never answered): ${gd.cancelled.map((x) => x.tool).join(", ")}` : ""].filter(Boolean).join("\n\n");
        message = tail ? `${seed.trimEnd()}\n\n${tail}\n` : seed;
      }
      // r2 D1: the last check, after the last await (ens seed, awt resume): the agent is still idle, no pcic job started and no message
      // came after the safe point. From here to the /clear send nothing awaits, so /clear never lands in a turn that started meanwhile.
      const s3 = seat ? await h.refresh().then(() => h.current(), () => null) : null;
      const after = seat && messageAfter(a, st, f);
      if (seat && (after || !s3 || (s3.status !== "idle" && s3.status !== "closed") || !!s3.activeTurn || (s3.pendingPermissions?.length ?? 0) > 0 || a.turnStart !== null || a.job || a.state === "checkpoint" || a.state === "compact" || a.state === "queued")) {
        const why = after || a.turnStart !== null ? "message_after_safe_point" : a.job || ["checkpoint", "compact", "queued"].includes(a.state) ? "pcic_job" : "not_idle_at_clear";
        refuse(st, why);
        if (seat && f.by === "self") dropRequest(st, why, why === "message_after_safe_point" ? SEAT_DROP_LINE : undefined);
        return;
      }
      // g12-R64: end and start rows before the clear
      endRow(st, f.reason, f.by, extra);
      const nid = instanceId(st.lineage, next);
      row({ event_id: `${nid}:start`, kind: "instance_start", lineage_id: st.lineage, instance_id: nid, prev_instance_id: instanceId(st.lineage, st.n), agent_id: a.id,
        trait_set: st.traitSet, start: new Date(d.now()).toISOString(), action: c.action, seed_sha256: seed ? sha256(seed) : null, seed_bytes: Buffer.byteLength(seed), trait_sha256: null });
      if (f.line !== undefined && !st.acted.includes(f.line)) st.acted.push(f.line);
      const tokensBefore = st.contextTokens;
      const prevN = st.n, prevSession = st.session ?? rec?.sessionId ?? null;
      Object.assign(st, fresh(st.lineage, a.id, next, d.now(), st.traitSet), { streak: st.streak, reqSince: st.reqSince, acted: st.acted.slice(-50), alerted: [], parked: false, prevSession, lastEnd: st.lastEnd, idleAnchor: st.idleAnchor });
      if (c.action === "respawn") { // g12-R73: the seed is saved, and marked pending, in the same write that opens the new instance, before /clear
        atomicWrite(seedPath(st), message);
        st.seedPending = { nid, sha: sha256(message), at: d.now(), tries: 0 };
      }
      save(st);
      if (c.action === "respawn") hist(a.id, "g12_seed", undefined, { lineage: st.lineage, bytes: Buffer.byteLength(message), tokens_before: tokensBefore }); // G1.CLEAR measurement
      d.cleared?.(a.id); // before the send: the turn ends of /clear and the seed see the size drop as G12's, not as a manual /compact
      if (c.action !== "respawn") {
        const out = await d.sender.compact(a.id, c.clear_timeout_s, `${MSG_PREFIX}g12compact-${safeName(nid)}`);
        if (out.kind !== "completed") {
          row({ event_id: `${nid}:clear_failed`, kind: "clear_failed", lineage_id: st.lineage, instance_id: nid, prev_instance_id: instanceId(st.lineage, prevN), agent_id: a.id, why: out.kind === "failed" ? out.code : out.kind, at: new Date(d.now()).toISOString() });
          failed(st, "clear_failed");
        } else { st.streak = 0; hist(a.id, "g12_compacted", f.reason); }
        return;
      }
      // g12-R73: the seeding signal covers the whole clear; /clear, then the seed queued behind it in the same tick
      signal(a.id, d.now() + c.clear_timeout_s * 1000 + c.seeding_ms);
      const clearP = d.sender.turn(a.id, "/clear", c.clear_timeout_s, `${MSG_PREFIX}g12clear-${safeName(nid)}`);
      handed = true;
      track(deliver(a, st, message, nid, clearP, f));
    } finally { if (!handed) { save(st); if (locked) unlock(st); busy.delete(a.id); } }
  }

  /** g12-R69 guard 1, g12-R68: a seat's request that cannot be acted on now is dropped (never carried across), with one quiet line when given. */
  function dropRequest(st: LineageState, why: string, line?: string, agentId = st.agentId) {
    if (!st.fired) return;
    hist(agentId, "g12_dropped", why);
    st.fired = null; st.selfAt = null;
    if (line) void d.sender.say(agentId, line, `${MSG_PREFIX}g12drop-${safeName(instanceId(st.lineage, st.n))}-${d.now()}`).catch(() => false);
  }

  /** g12-R69 guard 1: a user or agent message reached the agent after its safe point (a later turn ended, started, or is running). */
  const messageAfter = (a: AgentView, st: LineageState, f: Fired) =>
    (f.turnSeq !== undefined && st.turns > f.turnSeq) || a.turnStart !== null || (f.foreignSeq !== undefined && a.foreignSeq !== undefined && a.foreignSeq !== f.foreignSeq);

  /** g12-R68, g12-R69: a seat's request: the handoff ref from the request's turn, no message after it, then the clear. */
  async function seatAct(a: AgentView, st: LineageState, f: Fired): Promise<void> {
    if (f.reason === "killed") return clear(a, st, f, null, true);
    const asked = f.turnSeq !== undefined && st.selfAt !== null && st.selfAt >= (f.winFrom ?? f.at) - 1;
    if (!asked) { if (d.now() >= f.deadline) refuse(st, "waiting_for_announcement"); return; } // a seat is asked, never cleared without its own announcement
    if (messageAfter(a, st, f)) { dropRequest(st, "message_after_safe_point", SEAT_DROP_LINE); return; }
    const awtDir = d.store.session(a.id)?.awtDir ?? null;
    const target = await handoffSince(awtDir, f.winFrom ?? f.at);
    const home = g().awt_home || awtDir || "";
    const real = (x: string) => { try { return realpathSync(x); } catch { return null; } }; // r2 N2: a symlink out of the awt home does not count
    const lex = target && home ? (isAbsolute(target) ? resolve(target) : resolve(awtDir ?? home, target)) : null;
    const path = lex ? real(lex) : null, root = home ? real(home) : null;
    // G1.COMPACTGUARD: the configured state-file directory (cfg.stateFile, where the handoff files live) is a second allowed root
    const sfDir = d.cfg().stateFile ? dirname(d.cfg().stateFile) : "", sfRoot = sfDir && isAbsolute(sfDir) ? real(sfDir) : null;
    const within = (r: string | null) => !!path && !!r && (path + "/").startsWith(r + "/") && path !== r;
    if (!target) { dropRequest(st, "no_handoff", SEAT_NO_HANDOFF_LINE); return; }
    if (!within(root) && !within(sfRoot)) { dropRequest(st, "handoff_outside_awt", SEAT_OUTSIDE_LINE); return; }
    f.by = "self";
    await clear(a, st, f, path, false);
  }

  /** Runs from the sweep: clears whose time has come, re-sent seeds, and the lost-instance sweep (g12-R64). */
  async function tick(agents: Iterable<AgentView>): Promise<void> {
    if (!on() || !d.paseo()) return;
    for (const a of agents) {
      if (busy.has(a.id) || idling.has(a.id) || !scoped(a)) continue;
      try { await serial(a.id, () => tickOne(a)); } catch { d.log("pcic: g12 tick failed"); }
    }
  }
  async function tickOne(a: AgentView): Promise<void> {
    if (busy.has(a.id) || idling.has(a.id)) return;
    const st = load(lineageOf(a));
    if (!st || st.agentId !== a.id || st.killed) return;
    if (st.seedPending) { await resend(a, st); return; }
    if (await lost(a, st)) { save(st); return; }
    // G1.CLEAR: ens was unavailable at the last poll. Poll again once the 10 min cooldown is over, with no new turn end needed:
    // a seat that announced compact-me and went idle gets its request read and its token line checked as soon as ens answers.
    if (!st.fired && st.ensRetryAt && d.now() >= st.ensRetryAt) { st.ensRetryAt = undefined; await poll(a, st); save(st); }
    const f = st.fired;
    if (!f || st.parked) { save(st); return; }
    if (f.pending) return; // g12-R70: the idle checkpoint turn is in flight
    const t = d.now();
    if (f.retryAt && t < f.retryAt) return;
    if (isSeat(a.labels)) { await seatAct(a, st, f); save(st); return; }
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

  /** g12-R73: a seed that was saved but not delivered (pcic or Paseo restarted mid-respawn, or the send failed) is re-sent once the agent is idle. */
  async function resend(a: AgentView, st: LineageState): Promise<void> {
    const sp = st.seedPending as SeedPending;
    if (st.parked) return;
    const paseo = d.paseo(); if (!paseo) return;
    const h = paseo.agents.ref(a.id);
    try { await h.refresh(); } catch { return; }
    const s = h.current();
    // r5 (Q3 nit i): a cleared seat whose agent errored or was archived would otherwise wait for its seed with no alarm
    if (s && (s.archivedAt || s.status === "error") && !st.alerted.includes(`seed_agent_gone:${sp.nid}`)) { alarm(st, `seed_agent_gone:${sp.nid}`, `pcic g12: ${sp.nid} still has no seed delivered and the agent is ${s.archivedAt ? "archived" : "in error"}; pcic cannot seed it`); save(st); }
    if (!s || s.archivedAt || (s.status !== "idle" && s.status !== "closed") || s.activeTurn || a.turnStart !== null) return;
    let text: string | null = null;
    try { text = readFileSync(seedPath(st), "utf8"); } catch {}
    if (text === null || sha256(text) !== sp.sha) {
      st.seedPending = null;
      alarm(st, `seed_lost:${sp.nid}`, `pcic g12: the saved seed of ${sp.nid} is missing or changed; the agent was cleared and has no seed`);
      failed(st, "seed_lost"); save(st); return;
    }
    // r2 D4: idempotent without relying on Paseo's message-id dedup (and the CLI path has no message id): a seed already in the
    // agent's timeline (by its message id or its exact text) was delivered; the mark is settled and nothing is sent again.
    const mid = `${MSG_PREFIX}g12seed-${safeName(sp.nid)}${wipeSuffix(sp.wipes)}`;
    const place0 = await seedPlace(a.id, sp.nid, mid, text);
    if (place0 === "unknown") { unreadable(st, sp.nid); save(st); return; } // r5: the timeline could not be read: send nothing, retry on the next tick
    if (place0 !== "absent") { st.seedPending = null; st.streak = 0; hist(a.id, "g12_seed_already_delivered", sp.nid); save(st); return; }
    // r2 D3: seed only a context that was cleared. With no proof of a session change since the clear started (a crash before /clear
    // reached Paseo, or a /clear whose new session has no record yet), /clear is sent again first: clearing an already empty session is harmless.
    const rec = d.store.session(a.id);
    const cleared = !!rec?.sessionId && !!st.prevSession && rec.sessionId !== st.prevSession;
    // r3: ...but not when the agent has worked since: with no session change and a turn counted in this instance, the old context is
    // live (Paseo restarted before /clear ran and the owner talked to it). A /clear would wipe those turns; leave it and raise an alarm.
    if (!cleared && st.turns > 0) {
      row({ event_id: `${sp.nid}:seed_stale_context`, kind: "seed_stale_context", lineage_id: st.lineage, instance_id: sp.nid, agent_id: a.id, turns: st.turns, at: new Date(d.now()).toISOString() });
      alarm(st, `seed_stale_context:${sp.nid}`, `pcic g12: ${sp.nid} has no seed delivered and no session change recorded, and the agent has worked since; pcic sent no /clear and no seed. Check whether the context was cleared; announce a safe point again`);
      st.seedPending = null; save(st); return;
    }
    // r3: the idle check again after the awaits above, with no await from here to the send
    try { await h.refresh(); } catch { return; }
    const s2 = h.current();
    if (!s2 || s2.archivedAt || (s2.status !== "idle" && s2.status !== "closed") || s2.activeTurn || a.turnStart !== null) return;
    if (!lock(st)) return;
    busy.add(a.id);
    try { // r4: a synchronous throw before deliver() owns the release must not leak busy and the lock
      hist(a.id, "g12_seed_resend", cleared ? "seed" : "clear_and_seed");
      let clearP: Promise<Outcome> | null = null;
      if (!cleared) {
        signal(a.id, d.now() + g().clear_timeout_s * 1000 + g().seeding_ms);
        d.cleared?.(a.id);
        clearP = d.sender.turn(a.id, "/clear", g().clear_timeout_s, `${MSG_PREFIX}g12clear-${safeName(sp.nid)}-r${sp.tries + 1}${wipeSuffix(sp.wipes)}`);
      } else signal(a.id, d.now() + 2 * g().seeding_touch_ms);
      track(deliver(a, st, text, sp.nid, clearP, null));
    } catch (e) { unlock(st); busy.delete(a.id); throw e; }
  }
  /**
   * r2 D4, r3: where the seed is in the agent's timeline, counted from the latest `/clear` pcic sent for this instance (its message id
   * starts `pcic-g12clear-<nid>`): "first" (the first user message after it), "not_first" (after it, behind another user message),
   * "absent" (not after it: never sent, or sent before the clear and so wiped). Without a clear marker in the window it is "first" when
   * the seed is anywhere, else "absent". The read is bounded but wide (`g12.timeline_window`, 2000 entries), so a long seed turn
   * cannot push the seed out of it (the earlier tail of 100 could).
   */
  async function seedPlace(agentId: string, nid: string, mid: string, text: string): Promise<"first" | "not_first" | "absent" | "unknown"> {
    // r5: "unknown" = the timeline could not be read (error, timeout, or a page with no entries array). It is never a wipe and never a send.
    let page: unknown = null;
    const tk = timer(TIMELINE_READ_MS);
    try { page = await Promise.race([(d.paseo() as PaseoLike).agents.ref(agentId).timeline.refetch({ direction: "tail", limit: g().timeline_window }), tk.promise.then(() => { throw new Error("timeline read timeout"); })]); } catch { return "unknown"; } finally { tk.cancel(); }
    const entries = (page as { entries?: unknown })?.entries;
    if (!Array.isArray(entries)) return "unknown";
    const users = entries.map((e: any) => e?.item).filter((i: any) => i?.type === "user_message");
    const idOf = (i: any) => pcicMessageId(i) ?? (typeof i.messageId === "string" ? i.messageId : null);
    const seedBase = mid.replace(/-w\d+$/, ""); // r4: the seed of any wipe count (-w<k>) is this instance's seed
    const isSeed = (i: any) => { const x = idOf(i); return x === seedBase || (typeof x === "string" && x.startsWith(`${seedBase}-w`)) || i.text === text; };
    let clearAt = -1;
    const base = `${MSG_PREFIX}g12clear-${safeName(nid)}`;
    users.forEach((i: any, j: number) => { const x = String(idOf(i) ?? ""); if (x === base || x.startsWith(`${base}-r`)) clearAt = j; });
    const after = clearAt >= 0 ? users.slice(clearAt + 1) : users;
    const k = after.findIndex(isSeed);
    return k < 0 ? "absent" : k === 0 || clearAt < 0 ? "first" : "not_first";
  }

  /** g12-R64: an instance that ended without a clean end gets its end event when first seen; it counts toward parking (g12-R65). */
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
    if (gone) { st.killed = true; st.killedWhy = s ? "archived" : "gone"; } // an archived or vanished agent starts no further instance
    return gone;
  }

  /** An archive seen by the hook: the open instance ends `lost:archived` unless pcic killed or is clearing it. */
  function archived(a: AgentView): void {
    if (!on() || busy.has(a.id) || !scoped(a)) return;
    const st = load(lineageOf(a));
    if (!st || st.agentId !== a.id || st.killed) return;
    try { endRow(st, "lost:archived", "pcic-forced", { open_tool_calls: null }); st.killed = true; st.killedWhy = "archived"; st.fired = null; save(st); } catch { d.log("pcic: g12 archive row failed"); }
  }

  /**
   * g12-R70: the seat's idle sweep trigger, run by the sweep before the cost idle job. "taken": G12 handles this idle period (the cost job
   * waits); "refused" or "off": the cost idle job runs as before. It sets `fired` (pending) first, sends one quiet checkpoint turn asking for
   * the records, the handoff ref and `pcic compact-me`, and at the end of that own turn reads the request and the ref and runs the guards.
   */
  async function idle(a: AgentView): Promise<"off" | "taken" | "refused"> {
    if (!on() || !isSeat(a.labels) || !d.paseo()) return "off";
    if (busy.has(a.id) || idling.has(a.id)) return "taken";
    if (d.recordsLatched?.(a.id)) return "refused"; // G12.P7L r2: the one records turn for this compaction was already sent
    const lineage = lineageOf(a);
    let verdict: "taken" | "refused" = "refused";
    await serial(a.id, async () => {
      const st = load(lineage) ?? fresh(lineage, a.id, 0, d.now());
      if (st.agentId !== a.id || st.killed || st.parked) return;
      if (st.seedPending) { verdict = "taken"; return; } // the tick re-sends the seed first
      if (a.anchor === undefined || st.idleAnchor === a.anchor || st.fired) return; // once per idle period; an open request waits for its own path
      st.idleAnchor = a.anchor;
      const h = (d.paseo() as PaseoLike).agents.ref(a.id);
      idling.add(a.id); // the claim before the guards' awaits (see clear()); released on every refusal
      let gd = await guards(a, st, h, false, false);
      if (!gd.why && (a.job || a.state !== "idle_wait")) gd = { ...gd, why: "pcic_job" };
      if (gd.why) { idling.delete(a.id); refuse(st, `idle:${gd.why}`); save(st); return; }
      const t = d.now();
      st.fired = { reason: "idle", by: "self", at: t, deadline: t, notified: true, pending: true, winFrom: t, turnSeq: st.turns, foreignSeq: a.foreignSeq };
      save(st);
      verdict = "taken";
      d.markOwn?.(a.id);
      const anchor = a.anchor;
      const mid = `${MSG_PREFIX}g12idle-${safeName(instanceId(st.lineage, st.n))}-${t}`;
      track((async () => {
        try {
          const out = await d.sender.turn(a.id, SEAT_IDLE_TEXT, d.cfg().checkpointTimeoutSeconds ?? 300, mid);
          if (out.kind !== "completed") d.unmarkOwn?.(a.id); // r2 D5: a mark the idle turn never consumed must not swallow the owner's next turn
          await serial(a.id, async () => {
            const s2 = load(lineage);
            if (!s2?.fired || s2.fired.reason !== "idle") return;
            s2.fired.pending = false;
            // g12-R70: an own turn skips the after-turn step, so the request is read here, at the end of the own turn
            const reqAt = takeRequest(a);
            if (reqAt !== null) s2.selfAt = reqAt;
            if (out.kind !== "completed") { dropRequest(s2, "idle_turn_failed"); save(s2); return; } // r2 N4: no records proven, so the cost job keeps its own checkpoint
            if (reqAt === null || reqAt < s2.fired.at) { dropRequest(s2, "idle_no_request"); save(s2); d.idleRefused?.(a.id, anchor); return; }
            const n0 = s2.n;
            await seatAct(a, s2, s2.fired);
            if (s2.n === n0) { // refused: the request is dropped, the cost idle job runs, and it sends no second checkpoint turn
              if (s2.fired) dropRequest(s2, "idle_refused");
              d.idleRefused?.(a.id, anchor);
            }
            save(s2);
          });
        } finally { idling.delete(a.id); }
      })());
    });
    return verdict;
  }

  return {
    afterTurn, tick, archived, idle, load, enabled: on, seat: (a: { labels?: Record<string, string> }) => on() && isSeat(a.labels),
    busy: (id: string) => busy.has(id) || idling.has(id),
    /** Tests and shutdown: wait until no G12 background step (idle turn, seed turn) is running. */
    settle: async () => { while (bg.size) await Promise.allSettled([...bg]); },
  };
}
export type G12 = ReturnType<typeof makeG12>;

/** `pcic compact-me` (g12-R60): the agent's own request, read at its next turn end. Written only by the agent's own process. */
export function writeSelfRequest(home: string, agentId: string, at: number): string {
  const f = join(home, "requests", `${safeName(agentId)}.json`);
  atomicWrite(f, JSON.stringify({ at }));
  return f;
}
export const readLineageLog = (f: string): any[] => { try { return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
