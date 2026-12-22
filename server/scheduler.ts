// Per-agent state, hooks, sweeper and queue (SPEC: State machine, R1..R12, R16, R20, R26, R27, R35..R39).
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, renameSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { loadConfig, num, pcicHome } from "../server/common.mjs";
import { MSG_PREFIX } from "../shared/cold-card.js";
import { makeSender, realTimer, turnFirstUser, type Handle, type PaseoLike, type Snap, type Timer } from "./send.js";
import { makeStore, type SessionRecord } from "./store.js";
import { PAUSE_CODES, RECORDS_GRACE_MS, RECORDS_LATCH_MS, RECORDS_TEXT, SEAT_SOFT_LINE, type Config } from "./types.js";
import { runForced, runJob } from "./job.js";
import { makeCards, type CardChoice } from "./card.js";
import { cardsDir } from "./card.mjs";
import { makeG12, writeSelfRequest, type Effects } from "./lineage.js";
import { z } from "zod";
import { defineAgentTool } from "@getpaseo/plugin/server";

export type State = "untracked" | "active" | "idle_wait" | "queued" | "checkpoint" | "compact" | "done" | "skipped";
export interface Job { id: string; anchor: number; sent: number; ownSeen: number; foreign: boolean; startedAt: number; lastSendAt: number; ownOutcome: { code: string } | null }
export interface Agent {
  id: string; cwd: string; parent: string | null; labels: Record<string, string>; state: State; result?: string;
  anchor: number; due: number; deadline: number; ttlObs: number | null; turnStart: number | null; ownActive: boolean; job: Job | null;
  /** Context size and background-work count seen by the last check(), the trigger of the running compaction, and the forced-compaction bookkeeping (cost-R58..cost-R63). */
  tokens: number | null; bg: number; trigger: Trigger; lastTokens: number | null; force: { level: "soft" | "hard"; since: number } | null;
  turnsSince: number; lastForceAt: number; afterWatch: boolean; coolNoted: boolean;
  /** cost-R64, cost-R65: of the running or last compaction: a state file was known, the records check result, the nudge text sent. */
  sf: boolean; records: "ok" | "ok-unchanged" | "stale" | "latched-ok" | "latched-stale" | null; nudged: string | null;
  /** g12-R68: the start of the foreign turn that just ended, kept for G12 after `turnStart` is nulled. */
  g12TurnStart: number | null;
  /** g12-R70: G12 idle turns sent and not yet seen starting; the anchor whose one checkpoint turn G12 already sent; the seat soft line was sent. */
  g12Own: number; recordsDoneAnchor: number | null; seatSoftNoted: boolean;
  /** g12-R69 guard 1: foreign turn starts seen; G12 cleared the agent since the last size reading (its drop is logged as `g12`). */
  foreignSeq: number; g12Cleared: boolean;
  /** G12.P7L: when a records turn last completed for this agent; no further records turn until a compaction is seen or RECORDS_LATCH_MS passes. Persisted. */
  recordsLatchAt: number | null;
  /** G12.P7L r2: the settled result of that records turn, logged when a later job skips as latched. Persisted with it. */
  recordsLatchRec: "ok" | "ok-unchanged" | "stale" | null;
}
export type Trigger = "soft" | "hard" | "idle" | "manual";
type Kind = "idle" | "soft" | "hard" | "planned";
const COORD_ROLES = new Set(["lead", "backend", "observer"]);
const roleOf = (l: Record<string, string> | undefined) => Object.entries(l ?? {}).filter(([k]) => k === "role" || k.endsWith(".role")).map(([, v]) => v);
/** cost-R58: a coordinator by its labels: any `*.role` label whose value is lead, backend or observer. */
export const coordRole = (l: Record<string, string> | undefined) => roleOf(l).some((v) => COORD_ROLES.has(v));
/** cost-R58: a worker by its labels: role worker, or an `ens.task` label without a coordinator role. */
export const workerLabels = (l: Record<string, string> | undefined) => !coordRole(l) && (roleOf(l).includes("worker") || (l !== undefined && "ens.task" in l));
export interface Deps {
  env: NodeJS.ProcessEnv; now?: () => number; timer?: Timer; log?: (m: string) => void; cliTimeoutMs?: number;
  /** G12 (g12-R62): the awt in-flight-effect query; the default stub answers "unknown", which blocks every clear. */
  effects?: Effects;
}
const PARENT_LABEL = "paseo.parent-agent-id";

export function createPcic(deps: Deps) {
  const env = deps.env, now = deps.now ?? Date.now, timer = deps.timer ?? realTimer;
  const home = pcicHome(env);
  const warned = new Set<string>();
  const log = (m: string) => { if (!warned.has(m)) { warned.add(m); (deps.log ?? ((x) => process.stderr.write(x + "\n")))(m); } };
  const store = makeStore(home, now, log);
  let cfg = loadConfig(env, (m) => log(`pcic: ${m}`)) as Config;
  let cfgSig = "";
  const agents = new Map<string, Agent>();
  let paseo: PaseoLike | null = null;
  let closed = false, sweeping = false, startP: Promise<void> | null = null;
  const inflight = new Set<Promise<void>>();
  const starts: number[] = [];
  let lastStart = 0;
  const sender = makeSender({ paseo: () => paseo, cfg: () => cfg, env, timer, log, cliTimeoutMs: deps.cliTimeoutMs });

  const cards = makeCards({ home, env, now, cfg: () => cfg, store, log, paseo: () => paseo, sender });
  const g12 = makeG12({ home, env, now, cfg: () => cfg, store, log, paseo: () => paseo, sender, effects: deps.effects, timer, // g12-R58..R75, off unless g12.enabled
    markOwn: (id) => { const a = agents.get(id); if (a) a.g12Own++; },
    unmarkOwn: (id) => { const a = agents.get(id); if (a && a.g12Own > 0) a.g12Own--; },
    idleRefused: (id, anchor) => { const a = agents.get(id); if (a && a.anchor === anchor) { a.recordsDoneAnchor = anchor; a.recordsLatchAt = now(); a.recordsLatchRec = "ok"; persist(a); } }, // G12.P7L r2: the idle turn was this compaction's records turn
    recordsLatched: (id) => { const a = agents.get(id); return !!a && a.recordsLatchAt !== null && now() >= a.recordsLatchAt && now() - a.recordsLatchAt < RECORDS_LATCH_MS; },
    cleared: (id) => { const a = agents.get(id); if (a) a.g12Cleared = true; } });
  const watchers = new Set<FSWatcher>();

  const reloadConfig = () => {
    let sig = "";
    try { const s = statSync(join(home, "config.json")); sig = `${s.mtimeMs}:${s.size}`; } catch {}
    if (sig === cfgSig && cfgSig !== "") return;
    cfgSig = sig || "none";
    cfg = loadConfig(env, (m) => log(`pcic: ${m}`)) as Config;
  };
  const claudeOnly = (p: string | undefined) => p === "claude";
  const handle = (id: string): Handle => (paseo as PaseoLike).agents.ref(id);
  const excluded = (a: { id: string; cwd: string }) => cfg.exclude.some((e) => e === a.id || (a.cwd && a.cwd.startsWith(e)));
  const optedOut = (a: Agent) => a.labels.pcic === "off" || excluded(a);

  const effTtl = (a: Agent, rec: SessionRecord | null) => {
    const obs = num(rec?.ttlObserved) ?? a.ttlObs;
    if (obs) a.ttlObs = obs;
    return Math.min(cfg.ttlSeconds, a.ttlObs ?? Infinity);
  };
  /** G12.AGG r1: g12.seat_idle_seconds / g12.seat_min_tokens, read from the live config on every use (so a config reload applies at once). Null = unset or invalid: today's behaviour. */
  const seatKey = (k: "seat_idle_seconds" | "seat_min_tokens", min: number): number | null => { const v = (cfg.g12 as Record<string, unknown> | undefined)?.[k]; return typeof v === "number" && Number.isInteger(v) && v >= min ? v : null; };
  /** When an agent's idle job is due: an enrolled seat (G12 on) uses g12.seat_idle_seconds when set; everything else idleSeconds. */
  const dueOf = (a: Agent) => a.anchor + (((g12.seat(a) ? seatKey("seat_idle_seconds", 1) : null) ?? cfg.idleSeconds) * 1000);
  const schedule = (a: Agent, anchor: number) => {
    const t = now(), rec = store.session(a.id), ttl = effTtl(a, rec);
    a.anchor = Math.min(anchor, t); // R9: an anchor in the future means the clock went backwards
    a.due = dueOf(a);
    a.deadline = a.anchor + ttl * 1000 - cfg.lateGraceSeconds * 1000;
    a.state = "idle_wait"; a.result = undefined;
    if (ttl <= 300 && cfg.ttlSeconds > 600) skip(a, "ttl_5m"); // R7: its cache would be cold by the time of the job
  };
  const mk = (id: string, cwd: string, labels: Record<string, string>, parent: string | null): Agent => {
    let a = agents.get(id);
    if (!a) {
      agents.set(id, (a = { id, cwd, parent, labels: labels ?? {}, state: "active", anchor: 0, due: 0, deadline: 0, ttlObs: null, turnStart: null, ownActive: false, job: null, tokens: null, bg: 0, trigger: "idle", lastTokens: null, force: null, turnsSince: 0, lastForceAt: 0, afterWatch: false, coolNoted: false, sf: false, records: null, nudged: null, g12TurnStart: null, g12Own: 0, recordsDoneAnchor: null, seatSoftNoted: false, foreignSeq: 0, g12Cleared: false, recordsLatchAt: null, recordsLatchRec: null }));
      const ps = store.agentState(id); // G12.P7L: survives a reload
      if (ps) { a.afterWatch = ps.afterWatch === true; a.nudged = typeof ps.nudged === "string" ? ps.nudged : null; a.recordsLatchAt = typeof ps.recordsLatchAt === "number" ? ps.recordsLatchAt : null; a.recordsLatchRec = ps.recordsLatchRec === "ok" || ps.recordsLatchRec === "ok-unchanged" || ps.recordsLatchRec === "stale" ? ps.recordsLatchRec : null; }
    }
    a.cwd = cwd || a.cwd; a.parent = parent ?? a.parent; if (labels) a.labels = labels;
    return a;
  };
  const absorb = (a: Agent, s: Snap | null) => { if (s?.labels) a.labels = s.labels; if (s?.cwd) a.cwd = s.cwd; };

  const hasChildren = (id: string) => [...agents.values()].some((x) => x.parent === id || x.labels[PARENT_LABEL] === id);
  /** cost-R58: a coordinator by role label, or (no role and no task label) by having children. */
  const coordinator = (a: Agent) => coordRole(a.labels) || (roleOf(a.labels).length === 0 && !workerLabels(a.labels) && hasChildren(a.id));
  /** cost-R64: the agent's state file: the label `pcic.state-file` wins; else the config template, for coordinators only. Null when none is known. */
  const stateFileOf = (a: Agent): string | null => {
    const tpl = a.labels["pcic.state-file"] || (cfg.stateFile && coordinator(a) ? cfg.stateFile : "");
    return tpl ? tpl.split("{agentId}").join(a.id).split("{agentShort}").join(a.id.slice(0, 8)) : null;
  };
  /** cost-R63: one JSON line per compaction for the observer. A failure to write is never fatal. */
  const writeCompactionLog = (rec: Record<string, unknown>) => {
    try { appendFileSync(env.PCIC_COMPACTIONS_LOG || cfg.compactionsLog,JSON.stringify({ ts: new Date(now()).toISOString(), ...rec }) + "\n"); } catch (e) { log(`pcic: compactions log write failed (${(e as NodeJS.ErrnoException)?.code ?? "error"})`); }
  };
  const persist = (a: Agent) => store.saveAgentState(a.id, { afterWatch: a.afterWatch, nudged: a.nudged, recordsLatchAt: a.recordsLatchAt, recordsLatchRec: a.recordsLatchRec });
  const onCompacted = (a: Agent) => {
    writeCompactionLog({ agent: a.id, before_tokens: a.tokens, after_tokens: null, trigger: a.trigger, background: a.bg, state: a.sf ? "file" : "none", ...(a.records ? { records: a.records } : {}) });
    log(`pcic: compaction trigger=${a.trigger} before=${a.tokens ?? "?"} background=${a.bg} at=${now()}`);
    a.afterWatch = true; a.turnsSince = 0; a.coolNoted = false; a.recordsLatchAt = null; a.recordsLatchRec = null; // G12.P7L: the next compaction asks again
    if (a.trigger !== "idle") a.lastForceAt = now();
    persist(a);
  };
  const finish = (a: Agent, state: "done" | "skipped", result: string, ev: { event: string; reason?: string; tokens?: number | null; pre?: number | null; post?: number | null; mode?: string; ms?: number }) => {
    if (a.state !== "active") { a.state = state; a.result = result; } // when the owner is back, the new turn owns the state
    store.hist({ agent: a.id, ...ev, ...(ev.event === "compacted" ? { trigger: a.trigger, bg: a.bg } : {}) } as any);
    if (ev.event === "compacted") onCompacted(a);
  };
  const skip = (a: Agent, reason: string) => finish(a, "skipped", reason, { event: "skipped", reason });

  /** R10. Returns the skip reason, or null when the agent may be handled now. */
  async function check(a: Agent, strict = true, kind: Kind = "idle"): Promise<string | null> {
    if (!cfg.enabled) return "disabled";
    if (store.pause() !== null && (store.pause() as number) > now()) return "paused";
    const h = handle(a.id);
    try { await h.refresh(); } catch { return "not_idle"; }
    const s = h.current();
    if (!s) return "not_idle";
    absorb(a, s);
    if (!claudeOnly(s.provider ?? "claude") || s.archivedAt) return "excluded";
    if (optedOut(a)) return a.labels.pcic === "off" ? "opted_out" : "excluded";
    if (s.internal || s.background) return "excluded";
    const seat = g12.seat(a); // g12-R67: an enrolled seat is always handled: no path leaves it unbounded
    if (!seat && workerLabels(a.labels)) return "worker"; // cost-R58: workers are short-lived
    if (!seat && (a.parent || s.labels?.[PARENT_LABEL]) && !cfg.includeSubagents && !coordRole(a.labels)) return "subagent"; // cost-R58: a coordinator has a parent too
    if ((s.status !== "idle" && s.status !== "closed") || s.activeTurn || (s.pendingPermissions?.length ?? 0) > 0) return "not_idle";
    const bg = num(s.backgroundWork?.count) ?? 0; a.bg = bg;
    // cost-R59: background jobs are not part of the context and their notices arrive after a compaction; only the soft line waits for them.
    if (bg > 0 && (kind === "soft" || !coordinator(a))) return "background_work";
    if (a.job?.foreign || g12.busy(a.id)) return "not_idle";
    const used = num(s.lastUsage?.contextWindowUsedTokens);
    const tokens = used ? used : num(store.session(a.id)?.contextTokens) || null;
    if (tokens === null) return "unknown_context";
    if (tokens < (kind === "soft" ? cfg.softTokens : kind === "hard" ? (seat ? cfg.seatHardTokens : cfg.hardTokens) : (seat ? seatKey("seat_min_tokens", 0) ?? cfg.minContextTokens : cfg.minContextTokens))) return "small";
    a.tokens = tokens;
    if (strict && kind === "idle" && effTtl(a, store.session(a.id)) <= 300 && cfg.ttlSeconds > 600) return "ttl_5m";
    return null;
  }

  // ---- hooks ----------------------------------------------------------------------------------
  const startIfNeeded = (p: PaseoLike) => { paseo = p; if (!startP) startP = start(); return startP; };

  async function start() {
    try {
      store.ensure();
      store.pruneClaims();
      store.pruneAgents();
      for (const id of store.listJobs()) { store.hist({ agent: id, event: "interrupted" }); store.removeJob(id); } // R38
      const list = await (paseo as PaseoLike).agents.list();
      for (const e of list.entries as any[]) {
        const s: Snap & { id: string } = e?.agent ?? e;
        if (!s?.id || agents.has(s.id)) continue;
        if (!claudeOnly(s.provider) || s.archivedAt) continue;
        const a = mk(s.id, s.cwd ?? "", s.labels ?? {}, s.labels?.[PARENT_LABEL] ?? null);
        if (optedOut(a) || s.internal || s.background) { a.state = "untracked"; continue; }
        if (s.status === "running" || s.status === "initializing") continue;
        const rec = store.session(a.id);
        const act = Date.parse(s.updatedAt ?? "");
        const anchor = Math.max(Number.isFinite(act) ? act : 0, num(rec?.lastAssistantAt) ?? 0);
        if (anchor > 0) schedule(a, anchor); else { a.state = "untracked"; }
      }
    } catch (e) { log(`pcic: start failed (${(e as Error)?.name ?? "error"})`); }
  }

  /** R16. Paseo publishes turn_started before it records the prompt, so only this turn's own entries (by turnId) count; none yet means pcic's. */
  async function ownTurn(a: Agent, turnId: string | null): Promise<boolean> {
    const j = a.job;
    if (!j || j.sent === 0 || j.ownSeen >= j.sent) return false;
    let first: { text: string; messageId: string | null } | null = null;
    try { if (turnId) first = turnFirstUser(await handle(a.id).timeline.refetch({ direction: "tail", limit: 20, wholeTurns: true }), turnId); } catch {}
    const own = first === null ? true : (first.messageId?.startsWith(MSG_PREFIX) ?? false) || first.text.startsWith("[pcic checkpoint]") || first.text.startsWith("/compact"); // R16, R52 (a forced compaction carries the keep list after /compact)
    if (own) j.ownSeen++;
    return own;
  }

  /** g12-R70: the turn's first user message is G12's idle turn (by its message id); none yet counts as G12's, as in R16. */
  async function g12OwnTurn(a: Agent, turnId: string | null): Promise<boolean> {
    let first: { text: string; messageId: string | null } | null = null;
    try { if (turnId) first = turnFirstUser(await handle(a.id).timeline.refetch({ direction: "tail", limit: 20, wholeTurns: true }), turnId); } catch {}
    return first === null || (first.messageId?.startsWith(`${MSG_PREFIX}g12idle-`) ?? false);
  }

  /**
   * G12.AGG r1: does this outside turn end the latch? Yes when it started more than RECORDS_GRACE_MS after the latch was set, or when its first
   * message is the owner's (not a queued agent message: the 22-Dec repeats came from those, within about 70 s). Unknown source: keep the latch (bounded by RECORDS_LATCH_MS).
   */
  async function outsideClearsLatch(a: Agent, at: number, turnId: string | null): Promise<boolean> {
    if ((a.turnStart ?? now()) - at > RECORDS_GRACE_MS) return true;
    let first: { text: string; messageId: string | null } | null = null;
    try { if (turnId) first = turnFirstUser(await handle(a.id).timeline.refetch({ direction: "tail", limit: 20, wholeTurns: true }), turnId); } catch {}
    return first !== null && !/^\s*(<paseo-message\b|\[agent\])/.test(first.text);
  }

  /** The agent's own safe-point request as a tool (same file as `pcic compact-me`). The agent id is the calling agent's, taken from the tool-call context, never from an argument. */
  const compactMeTool = defineAgentTool({
    name: "pcic_compact_me",
    title: "pcic compact me",
    description: "Request your own safe-point clear and reseed: call it as the last action of a turn, after your handoff is written and recorded (awt_ref kind handoff). It takes effect at your next turn end when the guards pass.",
    input: z.object({}),
    async execute(_input, context) {
      const id = context?.agent?.id;
      if (typeof id !== "string" || !id) return { text: "pcic_compact_me failed: no calling agent id in the tool context", isError: true };
      try { writeSelfRequest(home, id, now()); } catch (e) { return { text: `pcic_compact_me failed: could not write the request (${String((e as Error)?.message ?? e).split("\n")[0].slice(0, 160)})`, isError: true }; }
      return { text: "compact-me recorded: pcic clears and reseeds this session at the next turn end, when the guards pass" };
    },
  });

  const hooks = {
    async "agent.open.before"({ request }: any, ctx: any) {
      if (ctx?.paseo) void startIfNeeded(ctx.paseo);
      if (!claudeOnly(request?.provider) || (request.purpose && request.purpose !== "interactive")) return;
      try {
        reloadConfig();
        const off = request.labels?.pcic === "off" || excluded({ id: request.agentId, cwd: request.cwd ?? "" });
        const env2: Record<string, string> = { ...request.env, PCIC_HOME: home };
        if (off) env2.PCIC_OFF = "1";
        return { ...request, env: env2, tools: [...(request.tools ?? []).filter((t: any) => t.name !== compactMeTool.name), compactMeTool] };
      } catch (e) { log("pcic: open.before failed"); return; }
    },
    async "agent.turn.before"({ agent, turnId }: any, ctx: any) {
      try {
        if (!claudeOnly(agent?.provider)) return;
        if (ctx?.paseo) await startIfNeeded(ctx.paseo);
        const a = mk(agent.id, agent.cwd, null as any, agent.parentAgentId ?? null);
        if (await ownTurn(a, turnId ?? null)) { a.ownActive = true; return; }
        if (a.g12Own > 0 && (await g12OwnTurn(a, turnId ?? null))) { a.g12Own--; a.ownActive = true; return; } // g12-R70: the seat's idle turn is pcic's own
        if (a.job) { a.job.foreign = true; if (now() - a.job.lastSendAt <= 2000) store.hist({ agent: a.id, event: "race" }); }
        a.state = "active"; a.turnStart = now(); a.force = null; a.foreignSeq++; // a new turn: the size is judged again at its end
      } catch { log("pcic: turn.before failed"); }
    },
    async "agent.turn.after"({ agent, outcome, turnId }: any, ctx: any) {
      try {
        if (!claudeOnly(agent?.provider)) return;
        if (ctx?.paseo) await startIfNeeded(ctx.paseo);
        const a = mk(agent.id, agent.cwd, null as any, agent.parentAgentId ?? null);
        if (a.ownActive) { // R20, R27: pcic's own turn never moves the anchor
          a.ownActive = false;
          const code = outcome?.kind === "failed" ? String(outcome.error?.code ?? "error") : outcome?.kind === "canceled" ? "canceled" : null;
          if (code && a.job) a.job.ownOutcome = { code };
          if (code && PAUSE_CODES.has(code)) { const until = now() + cfg.pauseMinutes * 60e3; store.setPause(until, code); store.hist({ agent: a.id, event: "paused", reason: code }); }
          return;
        }
        if (store.pause() !== null) { store.clearPause(); } // a foreign turn completed: requests work again
        if (a.recordsLatchAt !== null && (await outsideClearsLatch(a, a.recordsLatchAt, turnId ?? null))) { a.recordsLatchAt = null; a.recordsLatchRec = null; persist(a); } // G12.AGG r1: an outside turn that did work after the records turn, or an owner turn: they no longer cover it
        reloadConfig();
        let snap: Snap | null = null;
        try { const h = handle(a.id); await h.refresh(); snap = h.current(); absorb(a, snap); } catch {}
        if (agent.parentAgentId) a.parent = agent.parentAgentId;
        a.state = "active";
        if (claudeOnly(agent.provider) && (a.labels.pcic === "off" || excluded(a))) { a.state = "untracked"; return; }
        const rec = store.session(a.id);
        const fresh = rec && a.turnStart !== null && (num(rec.writtenAt) ?? 0) >= a.turnStart && num(rec.lastAssistantAt) !== null;
        schedule(a, fresh ? (rec as SessionRecord).lastAssistantAt : now());
        a.g12TurnStart = a.turnStart; // g12-R68: a separate copy; turnStart itself is nulled as before
        a.turnStart = null;
        try { await g12.afterTurn(a, snap); } catch { log("pcic: g12 turn.after failed"); } // g12-R60: polled once per turn end, before the cost size check
        await afterTurn(a);
      } catch { log("pcic: turn.after failed"); }
    },
    async "agent.archive.after"({ agent }: any) { const a = agents.get(agent?.id); if (a) g12.archived(a); agents.delete(agent?.id); try { store.dropAgentState(agent?.id); } catch {} },
  };

  // ---- forced compaction (cost-R58..cost-R63) -----------------------------------------------------------
  const newJob = (a: Agent) => (anchor: number) => (a.job = { id: randomUUID(), anchor, sent: 0, ownSeen: 0, foreign: false, startedAt: now(), lastSendAt: 0, ownOutcome: null });
  /** After a foreign turn: log the size after a compaction, spot a manual one, and decide whether the size calls for a forced compaction. */
  async function afterTurn(a: Agent) {
    let s: Snap | null = null;
    try { const h = handle(a.id); await h.refresh(); s = h.current(); } catch {}
    const used = num(s?.lastUsage?.contextWindowUsedTokens);
    const tok = used ? used : num(store.session(a.id)?.contextTokens) || null;
    a.turnsSince++; a.force = null;
    if (tok !== null) {
      if (a.afterWatch) { writeCompactionLog({ agent: a.id, kind: "after", after_tokens: tok, ...(a.nudged ? { nudge: a.nudged } : {}) }); a.afterWatch = false; a.nudged = null; persist(a); }
      else if (a.lastTokens !== null && tok < a.lastTokens * 0.6) { writeCompactionLog({ agent: a.id, before_tokens: a.lastTokens, after_tokens: tok, trigger: a.g12Cleared ? "g12" : "manual", background: num(s?.backgroundWork?.count) ?? 0 }); a.g12Cleared = false; a.recordsLatchAt = null; a.recordsLatchRec = null; persist(a); } // heuristic: a drop of 40% with no pcic job is the owner's /compact, unless G12 cleared it
      a.lastTokens = tok;
    }
    const seat = g12.seat(a);
    if (seat) { // g12-R71: a seat's hard line is seatHardTokens (G12's own line comes first); its soft line is one quiet line, not a /compact
      if (tok === null || tok < cfg.softTokens) a.seatSoftNoted = false;
      else if (tok < cfg.seatHardTokens) {
        if (!a.seatSoftNoted) { a.seatSoftNoted = true; store.hist({ agent: a.id, event: "seat_soft_line" }); void sender.say(a.id, SEAT_SOFT_LINE.replace("{soft}", `${Math.round(cfg.softTokens / 1000)}K`), `${MSG_PREFIX}g12soft-${a.id}-${now()}`); }
        return;
      }
    }
    if (!cfg.forceCompact || tok === null || (!seat && (workerLabels(a.labels) || !coordinator(a)))) return;
    const level = tok >= (seat ? cfg.seatHardTokens : cfg.hardTokens) ? "hard" : tok >= cfg.softTokens ? "soft" : null;
    if (!level) return;
    const t = now();
    if (a.lastForceAt && (a.turnsSince < cfg.forceCooldownTurns || t - a.lastForceAt < cfg.forceCooldownMinutes * 60e3)) { if (!a.coolNoted) { a.coolNoted = true; store.hist({ agent: a.id, event: "skipped", reason: "cooldown" }); } return; }
    a.force = { level, since: t };
    if (level === "hard") await tryForce(a);
  }
  /** Starts the forced compaction when the agent may be handled now. `not_idle` keeps the request for the next sweep. */
  async function tryForce(a: Agent): Promise<void> {
    const f = a.force;
    if (!f || closed || !["idle_wait", "skipped", "done"].includes(a.state)) return;
    if (f.level === "soft" && now() - f.since < cfg.boundarySeconds * 1000) return; // cost-R60: a task boundary is a quiet stretch with no new turn
    if (inflight.size >= cfg.maxConcurrent) return;
    const why = await check(a, true, f.level);
    if (!a.force || !["idle_wait", "skipped", "done"].includes(a.state)) return;
    if (why === "not_idle") return;
    if (why === "background_work") return; // the soft line waits for background jobs; the hard line never does
    a.force = null;
    if (why) { store.hist({ agent: a.id, event: "skipped", reason: why }); return; }
    const t = now();
    while (starts.length && t - starts[0] > 3600e3) starts.shift();
    if (starts.length >= cfg.maxJobsPerHour) { store.hist({ agent: a.id, event: "skipped", reason: "rate_cap" }); return; }
    starts.push(t); lastStart = t;
    launchForced(a, f.level);
  }
  function launchForced(a: Agent, level: Kind): Promise<void> {
    a.trigger = level === "planned" ? "manual" : (level as Trigger); a.state = "compact";
    const p: Promise<void> = runForced({ a, cfg: () => cfg, store, sender, now, check: (x) => check(x, true, level), finish, handle, newJob: newJob(a), keepList: cfg.keepList, recordsText: RECORDS_TEXT, stateFile: stateFileOf(a), persist })
      .catch(() => log("pcic: forced job failed")).finally(() => { inflight.delete(p); if (a.job) a.job = null; });
    inflight.add(p);
    return p;
  }
  /** cost-R62: compacts every idle coordinator over the floor now (a planned restart is coming). Returns what happened to each. */
  async function compactCoordinators(): Promise<{ compacted: string[]; skipped: { id: string; reason: string }[] }> {
    const out = { compacted: [] as string[], skipped: [] as { id: string; reason: string }[] };
    reloadConfig();
    const list = [...agents.values()].filter((a) => a.state !== "untracked" && !workerLabels(a.labels) && coordinator(a));
    const one = async (a: Agent) => {
      if (!["idle_wait", "skipped", "done"].includes(a.state)) return void out.skipped.push({ id: a.id, reason: "busy" });
      const why = await check(a, true, "planned");
      if (why) return void out.skipped.push({ id: a.id, reason: why });
      await launchForced(a, "planned");
      const r = a.result ?? "";
      (r === "compacted" ? out.compacted : (out.skipped as any)).push(r === "compacted" ? a.id : { id: a.id, reason: r || "unknown" });
    };
    for (let i = 0; i < list.length; i += cfg.maxConcurrent) await Promise.all(list.slice(i, i + cfg.maxConcurrent).map(one));
    return out;
  }
  /** cost-R62: the CLI leaves requests/compact-coordinators.<id>.json; the sweep takes one, runs it in the background and writes <name>.done.json. */
  function takeRequests() {
    const dir = join(home, "requests");
    let names: string[] = [];
    try { names = readdirSync(dir).filter((n) => /^compact-coordinators\.[A-Za-z0-9_-]+\.json$/.test(n)); } catch { return; }
    for (const n of names) {
      try { renameSync(join(dir, n), join(dir, n.replace(/\.json$/, ".taken"))); } catch { continue; }
      const p: Promise<void> = compactCoordinators().then((res) => { writeFileSync(join(dir, n.replace(/\.json$/, ".done.json")), JSON.stringify({ at: new Date(now()).toISOString(), ...res })); })
        .catch(() => { try { writeFileSync(join(dir, n.replace(/\.json$/, ".done.json")), JSON.stringify({ error: "failed" })); } catch {} }).finally(() => inflight.delete(p));
      inflight.add(p);
    }
  }

  // ---- sweeper --------------------------------------------------------------------------------
  async function sweep(): Promise<void> {
    if (closed || sweeping) return;
    cards.prune(); // R49: even before the first hook event gives us a client
    if (!paseo) return;
    sweeping = true;
    try {
      await startP;
      reloadConfig();
      await cards.autoScan(); // R48: the fallback for the cards/ watcher
      const t = now();
      if (!cfg.enabled) { for (const a of agents.values()) if (a.state === "queued") { a.state = "done"; a.result = "disabled"; } return; }
      takeRequests();
      for (const a of [...agents.values()]) if (a.force) await tryForce(a);
      for (const a of [...agents.values()]) {
        if (a.state !== "idle_wait") continue;
        if (a.anchor > t) schedule(a, t); // R9
        if (optedOut(a)) { a.state = "untracked"; continue; }
        if (t > a.deadline) { skip(a, "late"); continue; }
        a.due = dueOf(a); // G12.AGG r1: a seat's idle time and a config change are applied here, not only when the turn ended
        if (t >= a.due) {
          const why = await check(a);
          if (a.state !== "idle_wait") continue;
          if (why === "opted_out") { a.state = "untracked"; continue; } // R35: a label read at the check
          if (why === "not_idle" && g12.busy(a.id)) continue; // g12-R70: G12's idle turn or clear is running; the next sweep looks again
          if (why) { skip(a, why); continue; }
          // g12-R70: an enrolled seat gets G12's idle trigger first; the cost idle job runs only on a sweep where G12 refused
          if ((await g12.idle(a)) === "taken") continue;
          if (a.state !== "idle_wait") continue;
          a.state = "queued"; store.hist({ agent: a.id, event: "scheduled" });
        }
      }
      await dequeue();
      await g12.tick([...agents.values()].filter((a) => a.state !== "untracked")); // g12-R63, g12-R64
    } catch { log("pcic: sweep failed"); } finally { sweeping = false; }
  }

  /** R12: earliest deadline first, at most maxConcurrent in flight, a stagger between starts, an hourly cap. */
  async function dequeue() {
    const queued = [...agents.values()].filter((a) => a.state === "queued").sort((x, y) => x.deadline - y.deadline);
    for (const a of queued) {
      const t = now();
      if (t > a.deadline) { skip(a, "late"); continue; }
      if (inflight.size >= cfg.maxConcurrent || t - lastStart < cfg.staggerSeconds * 1000) break;
      while (starts.length && t - starts[0] > 3600e3) starts.shift();
      if (starts.length >= cfg.maxJobsPerHour) { skip(a, "rate_cap"); continue; }
      const why = await check(a);
      if (a.state !== "queued") continue;
      if (why) { skip(a, why); continue; }
      starts.push(t); lastStart = t;
      a.state = cfg.checkpoint === "awt" && store.session(a.id)?.awtDir ? "checkpoint" : "compact"; a.trigger = "idle";
      const p: Promise<void> = runJob({ a, cfg: () => cfg, store, sender, now, check, finish, handle, newJob: newJob(a), stateFile: stateFileOf(a), recordsDone: a.recordsDoneAnchor === a.anchor, persist })
        .catch(() => log("pcic: job failed")).finally(() => { inflight.delete(p); if (a.job) a.job = null; });
      inflight.add(p);
    }
  }

  return {
    hooks, sweep, sender, store,
    /** R47: the RPC. `p` is the client the RPC handler received; with it the plugin can work after a daemon restart without waiting for a hook event. */
    choose: async (input: { cardId: string; choice: CardChoice; always?: boolean }, p?: PaseoLike) => { if (p && !closed) await startIfNeeded(p); reloadConfig(); return cards.choose(input); },
    autoScan: () => cards.autoScan(),
    /** cost-R62: the RPC and the test entry. `p` is the client the RPC handler received. */
    compactCoordinators: async (p?: PaseoLike) => { if (p && !closed) await startIfNeeded(p); await startP; return compactCoordinators(); },
    /** R48: watch cards/ so an auto card is acted on within moments. Returns the closer. A failed watch is not fatal: the sweep scans too. */
    watchCards: (): (() => void) => {
      try {
        mkdirSync(cardsDir(home), { recursive: true, mode: 0o700 });
        const w = watch(cardsDir(home), () => { void cards.autoScan(false); });
        w.on("error", () => { try { w.close(); } catch {} watchers.delete(w); });
        watchers.add(w);
        return () => { try { w.close(); } catch {} watchers.delete(w); };
      } catch { log("pcic: cannot watch cards/; the sweep scans instead"); return () => {}; }
    },
    /** Lets a test (or the plugin entry) start without a hook event. */
    start: (p: PaseoLike) => startIfNeeded(p),
    state: (id: string) => agents.get(id),
    config: () => cfg,
    idle: async () => { while (inflight.size) await Promise.allSettled([...inflight]); await g12.settle(); while (inflight.size) await Promise.allSettled([...inflight]); },
    /** R39 */
    cleanup: () => { closed = true; for (const w of watchers) { try { w.close(); } catch {} } watchers.clear(); sender.killChildren(); store.close(); },
  };
}
export type Pcic = ReturnType<typeof createPcic>;
