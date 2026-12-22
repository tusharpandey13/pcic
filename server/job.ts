// One job: checkpoint turn, then /compact (R13..R19). Both sends are quiet in the chat (R52). Never retried, never resumed.
import { readTail } from "../server/transcript.mjs";
import { msgId } from "../shared/cold-card.js";
import { rows, type Handle, type Mode, type Outcome } from "./send.js";
import type { Store } from "./store.js";
import { CHECKPOINT_TEXT, RECORDS_LATCH_MS, nudgeText, stateRecordsText, type Config } from "./types.js";
import type { Agent, Job } from "./scheduler.js";

type Ev = { event: string; reason?: string; tokens?: number | null; pre?: number | null; post?: number | null; mode?: string; ms?: number };
export interface JobCtx {
  a: Agent; cfg: () => Config; store: Store; now: () => number;
  sender: { mode(): Mode; checkpoint(id: string, text: string, s: number, messageId?: string): Promise<Outcome>; compact(id: string, s: number, messageId?: string, instruction?: string): Promise<Outcome> };
  check: (a: Agent) => Promise<string | null>;
  finish: (a: Agent, state: "done" | "skipped", result: string, ev: Ev) => void;
  handle: (id: string) => Handle;
  newJob: (anchor: number) => Job;
  /** cost-R64: the agent's state file, or null when none is known (the job then behaves as before). */
  stateFile?: string | null;
  /** g12-R70: a checkpoint turn for this compaction was already sent (the seat's G12 idle turn); send no second one. */
  recordsDone?: boolean;
  /** G12.P7L: save the agent's persisted facts (the records latch). */
  persist?: (a: Agent) => void;
}

/** G12.P7L: a records turn already completed for this agent since its last compaction (and not longer ago than RECORDS_LATCH_MS). */
const latched = (c: JobCtx): boolean => c.a.recordsLatchAt !== null && c.now() - c.a.recordsLatchAt < RECORDS_LATCH_MS && c.now() >= c.a.recordsLatchAt;
const setLatch = (c: JobCtx) => { c.a.recordsLatchAt = c.now(); try { c.persist?.(c.a); } catch {} };

const failCode = (o: Outcome, job: Job): string => (o.kind === "failed" ? job.ownOutcome?.code ?? o.code : o.kind === "timeout" ? "timeout" : "send_failed");
const instructionFor = (keepList: string, sf: string | null) => (sf ? `${keepList} State file: ${sf}` : keepList);

/** cost-R64: the reply of the records turn says DONE (its last assistant text, from the timeline). */
async function saidDone(c: JobCtx): Promise<boolean> {
  let page: unknown = null;
  try { page = await c.handle(c.a.id).timeline.refetch({ direction: "tail", limit: 20 }); } catch { return false; }
  const rs = rows(page);
  let from = -1;
  rs.forEach((r, i) => { if (r.type === "user_message" && r.text.startsWith("[pcic checkpoint]")) from = i; }); // only the reply to the latest records turn
  const replies = rs.slice(from + 1).filter((r) => r.type === "assistant_message");
  return /^\s*DONE\b/.test(replies.at(-1)?.text ?? "");
}

/**
 * cost-R64 (r3, G12.P7L): the records turn. With a state file the agent must write its open items there. The retry is skipped when the
 * reply says DONE (an agent with nothing new to write says DONE over an unchanged file; the old mtime guard retried that every time).
 * Otherwise one retry, then the job goes on as `stale`.
 * Returns `fail` (the job's result and event) or the records state.
 */
async function recordsStep(c: JobCtx, job: Job, text: string, sf: string | null, t0: number): Promise<{ fail: [string, Ev] } | { records: "ok" | "stale" | null }> {
  const { a, sender, now, store } = c, cfg = c.cfg();
  for (let i = 0; i < (sf ? 2 : 1); i++) {
    const why = await c.check(a);
    if (why) return { fail: [`aborted_${why}`, { event: "aborted", reason: why }] };
    if (job.foreign) return { fail: ["aborted_user", { event: "aborted", reason: "user" }] };
    job.sent++; job.lastSendAt = now();
    const out = await sender.checkpoint(a.id, text, cfg.checkpointTimeoutSeconds, msgId("checkpoint", i ? `${job.id}-2` : job.id));
    if (job.foreign) return { fail: ["aborted_user", { event: "aborted", reason: "user" }] };
    if (out.kind !== "completed" || job.ownOutcome) { const code = job.ownOutcome?.code ?? failCode(out, job); return { fail: [`checkpoint_failed:${code}`, { event: "checkpoint_failed", reason: code }] }; }
    store.hist({ agent: a.id, event: "checkpoint_ok", ms: now() - t0 });
    setLatch(c); // G12.P7L: one records turn per compaction, even if this job aborts later
    if (!sf) return { records: null };
    if (await saidDone(c)) return { records: "ok" }; // G12.P7L: an honest DONE with nothing new to write is final
  }
  return { records: "stale" };
}
/** cost-R65: one short turn after the compaction that points the agent at its state file. Never fails the job. */
async function nudge(c: JobCtx, job: Job, sf: string | null): Promise<void> {
  if (!sf || job.foreign) return;
  c.a.nudged = nudgeText(sf); try { c.persist?.(c.a); } catch {}
  job.sent++; job.lastSendAt = c.now();
  try { await c.sender.checkpoint(c.a.id, c.a.nudged, c.cfg().checkpointTimeoutSeconds, msgId("nudge", job.id)); } catch {}
}

export async function runJob(c: JobCtx): Promise<void> {
  const { a, store, sender, now, finish } = c;
  const cfg = c.cfg(), anchor = a.anchor, job = c.newJob(anchor), t0 = now();
  const done = (result: string, ev: Ev) => finish(a, "done", result, ev);
  const abort = (reason: string) => done(`aborted_${reason}`, { event: "aborted", reason });
  // R11: the claim comes before the first send. No claim, no job.
  const claim = store.claim(a.id, anchor);
  if (claim !== "ok") return finish(a, "skipped", "claimed", { event: "skipped", reason: "claimed" });
  try { store.writeJob(a.id, { jobId: job.id, anchor, phase: a.state, startedAt: t0 }); } catch {}
  const sf = c.stateFile ?? null; a.sf = !!sf; a.records = null; a.nudged = null;
  try {
    if (c.recordsDone) { // g12-R70: the seat's G12 idle turn already was this compaction's one checkpoint turn
      store.hist({ agent: a.id, event: "checkpoint_skipped", reason: "g12_idle_turn" });
    } else if (latched(c)) { // G12.P7L: a records turn already completed for this compaction (an earlier job aborted after it)
      store.hist({ agent: a.id, event: "checkpoint_skipped", reason: "records_latched" });
    } else if (sf) { // cost-R64: a known state file replaces the awt checkpoint with the checked records turn
      const r = await recordsStep(c, job, stateRecordsText(sf), sf, t0);
      if ("fail" in r) return done(r.fail[0], r.fail[1]);
      a.records = r.records;
    } else if (cfg.checkpoint === "awt" && store.session(a.id)?.awtDir) {
      const why = await c.check(a); // the last check runs in the same tick as the send below
      if (why) return abort(why);
      if (job.foreign) return abort("user");
      job.sent++; job.lastSendAt = now();
      const out = await sender.checkpoint(a.id, CHECKPOINT_TEXT, cfg.checkpointTimeoutSeconds, msgId("checkpoint", job.id));
      if (job.foreign) return abort("user");
      if (out.kind !== "completed" || job.ownOutcome) { const code = job.ownOutcome?.code ?? failCode(out, job); return done(`checkpoint_failed:${code}`, { event: "checkpoint_failed", reason: code }); }
      store.hist({ agent: a.id, event: "checkpoint_ok", ms: now() - t0 });
      setLatch(c);
    }
    a.state = "compact";
    const why = await c.check(a);
    if (why) return abort(why);
    // run() reports a canceled turn as idle; its turn.after may land only now (R15)
    const late = job.ownOutcome as { code: string } | null; // set by turn.after while we awaited
    if (late) { const code = late.code; return done(`checkpoint_failed:${code}`, { event: "checkpoint_failed", reason: code }); }
    if (job.foreign) return abort("user");
    if (now() >= a.deadline) return abort("late"); // R17
    try { store.writePending(a.id, job.id); store.writeJob(a.id, { jobId: job.id, anchor, phase: "compact", startedAt: t0 }); } catch { return abort("state"); }
    job.sent++; job.lastSendAt = now();
    const out = await sender.compact(a.id, cfg.compactTimeoutSeconds, msgId("compact", job.id), sf ? instructionFor(cfg.keepList, sf) : undefined);
    if (job.foreign) return abort("user");
    if (out.kind !== "completed" || job.ownOutcome) { const code = job.ownOutcome?.code ?? failCode(out, job); return done(`compact_failed:${code}`, { event: "compact_failed", reason: code, mode: sender.mode() }); }
    const mode = sender.mode();
    let page: unknown = null;
    try { page = await c.handle(a.id).timeline.refetch({ direction: "tail", limit: 50 }); } catch {}
    const rs = rows(page);
    let from = -1;
    rs.forEach((r, i) => { if (r.type === "user_message" && r.text.startsWith("/compact")) from = i; });
    const after = from >= 0 ? rs.slice(from + 1) : [];
    // R19: a compact_boundary newer than the job start, or a completed compaction item.
    let b: { at: number; pre: number | null; post: number | null } | null = null;
    const rec = store.session(a.id);
    if (rec?.transcriptPath) { const t = await readTail(rec.transcriptPath); if (t.boundary && t.boundary.at >= t0) b = t.boundary; }
    if (b || after.some((r) => r.type === "compaction" && r.status === "completed")) { done("compacted", { event: "compacted", pre: b?.pre, post: b?.post, mode, ms: now() - t0 }); return await nudge(c, job, sf); }
    return done("compact_unverified", { event: "compact_unverified", mode, ms: now() - t0 });
  } finally { try { store.removeJob(a.id); } catch {} }
}

/** cost-R58, cost-R64, cost-R65: a forced compaction. The records turn first (checked through the state file when there is one), then `/compact` with the keep list, then the nudge. Never retried. */
export async function runForced(c: JobCtx & { keepList: string; recordsText: string }): Promise<void> {
  const { a, store, sender, now, finish } = c;
  const cfg = c.cfg(), anchor = a.anchor, job = c.newJob(anchor), t0 = now();
  const done = (result: string, ev: Ev) => finish(a, "done", result, ev);
  const abort = (reason: string) => done(`aborted_${reason}`, { event: "aborted", reason });
  if (store.claim(a.id, anchor) !== "ok") return finish(a, "skipped", "claimed", { event: "skipped", reason: "claimed" });
  try { store.writeJob(a.id, { jobId: job.id, anchor, phase: a.state, startedAt: t0 }); } catch {}
  const sf = c.stateFile ?? null; a.sf = !!sf; a.records = null; a.nudged = null;
  try {
    if (latched(c)) store.hist({ agent: a.id, event: "checkpoint_skipped", reason: "records_latched" }); // G12.P7L
    else {
      const r = await recordsStep(c, job, sf ? stateRecordsText(sf) : c.recordsText, sf, t0);
      if ("fail" in r) return done(r.fail[0], r.fail[1]);
      a.records = r.records;
    }
    a.state = "compact";
    const why = await c.check(a);
    if (why) return abort(why);
    if (job.foreign) return abort("user");
    try { store.writePending(a.id, job.id); store.writeJob(a.id, { jobId: job.id, anchor, phase: "compact", startedAt: t0 }); } catch { return abort("state"); }
    job.sent++; job.lastSendAt = now();
    const out = await sender.compact(a.id, cfg.compactTimeoutSeconds, msgId("compact", job.id), instructionFor(c.keepList, sf));
    if (job.foreign) return abort("user");
    if (out.kind !== "completed" || job.ownOutcome) { const code = job.ownOutcome?.code ?? failCode(out, job); return done(`compact_failed:${code}`, { event: "compact_failed", reason: code, mode: sender.mode() }); }
    const mode = sender.mode();
    let page: unknown = null;
    try { page = await c.handle(a.id).timeline.refetch({ direction: "tail", limit: 50 }); } catch {}
    const rs = rows(page);
    let from = -1;
    rs.forEach((r, i) => { if (r.type === "user_message" && r.text.startsWith("/compact")) from = i; });
    const after = from >= 0 ? rs.slice(from + 1) : [];
    let b: { at: number; pre: number | null; post: number | null } | null = null;
    const rec = store.session(a.id);
    if (rec?.transcriptPath) { const t = await readTail(rec.transcriptPath); if (t.boundary && t.boundary.at >= t0) b = t.boundary; }
    if (b || after.some((r) => r.type === "compaction" && r.status === "completed")) { done("compacted", { event: "compacted", pre: b?.pre, post: b?.post, mode, ms: now() - t0 }); return await nudge(c, job, sf); }
    return done("compact_unverified", { event: "compact_unverified", mode, ms: now() - t0 });
  } finally { try { store.removeJob(a.id); } catch {} }
}
