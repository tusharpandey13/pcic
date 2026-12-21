// One job: checkpoint turn, then /compact (R13..R19). Both sends are quiet in the chat (R52). Never retried, never resumed.
import { readTail } from "../server/transcript.mjs";
import { msgId } from "../shared/cold-card.js";
import { rows, type Handle, type Mode, type Outcome } from "./send.js";
import type { Store } from "./store.js";
import { statSync } from "node:fs";
import { CHECKPOINT_TEXT, nudgeText, stateRecordsText, type Config } from "./types.js";
import type { Agent, Job } from "./scheduler.js";

type Ev = { event: string; reason?: string; tokens?: number | null; pre?: number | null; post?: number | null; mode?: string; ms?: number };
export interface JobCtx {
  a: Agent; cfg: () => Config; store: Store; now: () => number;
  sender: { mode(): Mode; checkpoint(id: string, text: string, s: number, messageId?: string): Promise<Outcome>; compact(id: string, s: number, messageId?: string, instruction?: string): Promise<Outcome> };
  check: (a: Agent) => Promise<string | null>;
  finish: (a: Agent, state: "done" | "skipped", result: string, ev: Ev) => void;
  handle: (id: string) => Handle;
  newJob: (anchor: number) => Job;
  /** R64: the agent's state file, or null when none is known (the job then behaves as before). */
  stateFile?: string | null;
}

const failCode = (o: Outcome, job: Job): string => (o.kind === "failed" ? job.ownOutcome?.code ?? o.code : o.kind === "timeout" ? "timeout" : "send_failed");
const mtimeOf = (p: string): number => { try { return statSync(p).mtimeMs; } catch { return -1; } };
const instructionFor = (keepList: string, sf: string | null) => (sf ? `${keepList} State file: ${sf}` : keepList);

/**
 * R64: the records turn. With a state file the agent must write its open items there; the file's mtime moving past its value
 * before the request is the proof of the write (a reply of DONE proves nothing). One retry, then the job goes on as `stale`.
 * Returns `fail` (the job's result and event) or the records state.
 */
async function recordsStep(c: JobCtx, job: Job, text: string, sf: string | null, t0: number): Promise<{ fail: [string, Ev] } | { records: "ok" | "stale" | null }> {
  const { a, sender, now, store } = c, cfg = c.cfg();
  const before = sf ? mtimeOf(sf) : -1;
  for (let i = 0; i < (sf ? 2 : 1); i++) {
    const why = await c.check(a);
    if (why) return { fail: [`aborted_${why}`, { event: "aborted", reason: why }] };
    if (job.foreign) return { fail: ["aborted_user", { event: "aborted", reason: "user" }] };
    job.sent++; job.lastSendAt = now();
    const out = await sender.checkpoint(a.id, text, cfg.checkpointTimeoutSeconds, msgId("checkpoint", i ? `${job.id}-2` : job.id));
    if (job.foreign) return { fail: ["aborted_user", { event: "aborted", reason: "user" }] };
    if (out.kind !== "completed" || job.ownOutcome) { const code = job.ownOutcome?.code ?? failCode(out, job); return { fail: [`checkpoint_failed:${code}`, { event: "checkpoint_failed", reason: code }] }; }
    store.hist({ agent: a.id, event: "checkpoint_ok", ms: now() - t0 });
    if (!sf || mtimeOf(sf) > before) return { records: sf ? "ok" : null };
  }
  return { records: "stale" };
}
/** R65: one short turn after the compaction that points the agent at its state file. Never fails the job. */
async function nudge(c: JobCtx, job: Job, sf: string | null): Promise<void> {
  if (!sf || job.foreign) return;
  c.a.nudged = nudgeText(sf);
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
    if (sf) { // R64: a known state file replaces the awt checkpoint with the checked records turn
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

/** R58, R64, R65: a forced compaction. The records turn first (checked through the state file when there is one), then `/compact` with the keep list, then the nudge. Never retried. */
export async function runForced(c: JobCtx & { keepList: string; recordsText: string }): Promise<void> {
  const { a, store, sender, now, finish } = c;
  const cfg = c.cfg(), anchor = a.anchor, job = c.newJob(anchor), t0 = now();
  const done = (result: string, ev: Ev) => finish(a, "done", result, ev);
  const abort = (reason: string) => done(`aborted_${reason}`, { event: "aborted", reason });
  if (store.claim(a.id, anchor) !== "ok") return finish(a, "skipped", "claimed", { event: "skipped", reason: "claimed" });
  try { store.writeJob(a.id, { jobId: job.id, anchor, phase: a.state, startedAt: t0 }); } catch {}
  const sf = c.stateFile ?? null; a.sf = !!sf; a.records = null; a.nudged = null;
  try {
    const r = await recordsStep(c, job, sf ? stateRecordsText(sf) : c.recordsText, sf, t0);
    if ("fail" in r) return done(r.fail[0], r.fail[1]);
    a.records = r.records;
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
