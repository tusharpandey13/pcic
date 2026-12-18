export interface Config {
  enabled: boolean; ttlSeconds: number; idleSeconds: number; lateGraceSeconds: number; minContextTokens: number; guard: boolean;
  checkpoint: "awt" | "off"; precompact: boolean; precompactExtra: string; includeSubagents: boolean; exclude: string[];
  maxConcurrent: number; staggerSeconds: number; maxJobsPerHour: number; checkpointTimeoutSeconds: number; compactTimeoutSeconds: number;
  pauseMinutes: number; sweepSeconds: number; sendMode: "auto" | "plugin" | "cli"; paseoBin: string;
  coldChoice: "ask" | "resume" | "checkpoint"; freshContextTokens: number; markerSeconds: number;
  prices: Record<string, unknown> | null;
  g12: { enabled?: boolean } & Record<string, unknown>;
}
/** G12 (R60, R61): the one quiet notice when a trigger fires. `{why}` and `{min}` are filled in. */
export const G12_NOTICE = `[pcic g12] Maintenance notice from the pcic tool, not a message from the owner. {why} reached for this lineage. At your next task boundary (within {min} min): commit your work, record where you stand (awt state --now "..." --next "..."), then run awt ref --kind handoff --title handoff <commit sha or file path> as your last step. That ref is your request (or run pcic compact-me, the one request command): this session is then cleared and restarted from the brief, the ledger and your handoff. If you do nothing, it is cleared after {min} min with your uncommitted work saved to a wip ref.`;
export const G12_TAG = "[pcic g12]";
export const CHECKPOINT_TEXT = `[pcic checkpoint] Maintenance turn from the pcic tool, not a message from the owner. This session has been idle; its prompt cache expires soon and the conversation will be compacted next. For this turn only: save state and start no work. Bring the awt record up to date: run awt state --now "<what you were doing, where you stopped>" --next "<the owner's pending next step>"; for each decision made since the last awt record, awt decide "<choice>" --why "<reason>"; for each fact needed later that is in no file, awt note "<fact>". Then reply with exactly one line: checkpoint saved, or checkpoint failed: <reason>. This is not a new task and does not change the task; its limits end with that reply.`;
/** R27: error codes that pause every job. Matched by code, never by message text. */
export const PAUSE_CODES = new Set(["rate_limit", "rate_limit_error", "overloaded", "overloaded_error", "usage_limit", "usage_limit_reached", "quota_exceeded", "authentication_error", "auth_error", "unauthorized", "invalid_api_key", "billing_error"]);
