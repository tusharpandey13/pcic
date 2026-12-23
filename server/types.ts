export interface Config {
  enabled: boolean; ttlSeconds: number; idleSeconds: number; lateGraceSeconds: number; minContextTokens: number; guard: boolean;
  checkpoint: "awt" | "off"; precompact: boolean; precompactExtra: string; includeSubagents: boolean; exclude: string[];
  maxConcurrent: number; staggerSeconds: number; maxJobsPerHour: number; checkpointTimeoutSeconds: number; compactTimeoutSeconds: number;
  pauseMinutes: number; sweepSeconds: number; sendMode: "auto" | "plugin" | "cli"; paseoBin: string;
  coldChoice: "ask" | "resume" | "checkpoint"; freshContextTokens: number; markerSeconds: number;
  prices: Record<string, unknown> | null;
  forceCompact: boolean; softTokens: number; hardTokens: number; boundarySeconds: number; forceCooldownTurns: number; forceCooldownMinutes: number;
  keepList: string; compactionsLog: string; stateFile: string;
  /** g12-R71: the cost hard line for an enrolled seat (G12 gets the first try at its own lower line). */
  seatHardTokens: number; clearHook: "shell" | "pcic";
  g12: { enabled?: boolean } & Record<string, unknown>;
}
/** cost-R64: the records turn when the agent has a state file. Starts with the checkpoint marker so pcic recognises its own turn. */
export const stateRecordsText = (file: string) => `[pcic checkpoint] Maintenance turn from the pcic tool, not a message from the owner. Your context will be compacted next. For this turn only: write your open items to ${file} now: who you are and your top goal; your agents and tasks with expected results; your watch, expect and schedule ids; promises and open owner questions; decisions since your last record with their paths. Start no other work. Then reply DONE. This is not a new task; its limits end with that reply.`;
/** G12.P7L r2: the longest a settled records turn counts for. A records turn speaks only for the work before it; the 22-Dec repeats all came within about 70 s of the first. */
export const RECORDS_LATCH_MS = 5 * 60e3;
/** G12.AGG r1: an outside turn that STARTS more than this after the latch was set clears it (it did work the records do not cover); so does any owner-sourced turn. */
export const RECORDS_GRACE_MS = 20e3;
/** cost-R65: the one short message after a compaction. */
export const nudgeText = (file: string) => `[agent] You were compacted. Re-read ${file} before anything else.`;
/** cost-R58: the first turn of a forced compaction. The records come first, so the summary can be thin. Starts with the checkpoint marker so pcic recognises its own turn. */
export const RECORDS_TEXT = `[pcic checkpoint] Maintenance turn from the pcic tool, not a message from the owner. Your context is large and will be compacted next. For this turn only: write any decision, promise or state that is not yet in your records (ledger, notes, result or state files) into them now, and start no other work. Then reply with exactly one line: records saved, or records failed: <reason>. This is not a new task; its limits end with that reply.`;
/** G12 (g12-R60, g12-R61): the one quiet notice when a trigger fires. `{why}` and `{min}` are filled in. */
export const G12_NOTICE = `[pcic g12] Maintenance notice from the pcic tool, not a message from the owner. {why} reached for this lineage. At your next task boundary (within {min} min): commit your work, record where you stand (awt state --now "..." --next "..."), then run awt ref --kind handoff --title handoff <commit sha or file path> as your last step. That ref is your request (or run pcic compact-me, the one request command): this session is then cleared and restarted from the brief, the ledger and your handoff. If you do nothing, it is cleared after {min} min with your uncommitted work saved to a wip ref.`;
export const G12_TAG = "[pcic g12]";
/** g12-R71: the seat variant of the notice. A seat has no wip fallback and no clear without its own handoff, so it is asked, not warned. `{why}` and `{hard}` are filled in. */
export const G12_SEAT_NOTICE = "[pcic] {why}: announce a safe point (awt handoff + pcic compact-me); otherwise /compact at {hard}";
/** g12-R71: for a seat the cost soft line is this one quiet line instead of a /compact. `{soft}` is filled in. */
export const SEAT_SOFT_LINE = "[pcic] context {soft}: announce a safe point when you reach one (awt handoff + pcic compact-me)";
/** g12-R69 guard 1: the one quiet line when a request is dropped because a message reached the agent after its safe point. */
export const SEAT_DROP_LINE = "[pcic] not compacted: message after your safe point; announce again";
/** g12-R68: the quiet line when compact-me came without a handoff ref written in the same turn. */
export const SEAT_NO_HANDOFF_LINE = "[pcic] not compacted: no handoff ref from the turn that ran pcic compact-me (awt ref <path> --kind handoff --title handoff); announce again";
/** G1.COMPACTGUARD: a handoff ref was seen but its file is outside the allowed directories. */
export const SEAT_OUTSIDE_LINE = "[pcic] not compacted: your handoff ref points outside the awt dir and the state-file dir; write the handoff there and run awt ref again";
/** g12-R70: the seat's idle checkpoint turn. Starts with the checkpoint marker, so it is pcic's own turn and never the task. */
export const SEAT_IDLE_TEXT = `[pcic checkpoint] Maintenance turn from the pcic tool, not a message from the owner. This seat has been idle and will be cleared and restarted from its records. For this turn only: bring awt up to date (awt state --now "..." --next "..."; an open note for each open promise, piece of work, wait, child and watch), write your handoff (awt ref <path> --kind handoff --title "handoff <date>"), then run pcic compact-me as the last action of this turn. If it is not safe now, run nothing and reply "not safe: <reason>". Start no other work. This is not a new task; its limits end with that reply.`;
export const CHECKPOINT_TEXT = `[pcic checkpoint] Maintenance turn from the pcic tool, not a message from the owner. This session has been idle; its prompt cache expires soon and the conversation will be compacted next. For this turn only: save state and start no work. Bring the awt record up to date: run awt state --now "<what you were doing, where you stopped>" --next "<the owner's pending next step>"; for each decision made since the last awt record, awt decide "<choice>" --why "<reason>"; for each fact needed later that is in no file, awt note "<fact>". Then reply with exactly one line: checkpoint saved, or checkpoint failed: <reason>. This is not a new task and does not change the task; its limits end with that reply.`;
/** R27: error codes that pause every job. Matched by code, never by message text. */
export const PAUSE_CODES = new Set(["rate_limit", "rate_limit_error", "overloaded", "overloaded_error", "usage_limit", "usage_limit_reached", "quota_exceeded", "authentication_error", "auth_error", "unauthorized", "invalid_api_key", "billing_error"]);
