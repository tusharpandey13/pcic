// The ens-core (f3e92244) output shapes pcic G12 reads, in one place, so the merged ens SPEC can replace them in one edit.
// Source: the ens backend's note of 19-Dec-2026 (verbs not built yet; ETA core/v0). Lineage ids are `<task>/<run>`.
//   ens lineage show <lineage> --json            -> SHOW
//   ens lineage requests [--since <line>] --json -> REQUESTS (a respawn stays open until an ingested end with reason respawn,
//                                                   a kill until reason killed: pcic keeps a --since cursor and acts once per line)
//   ens ingest-lineage                           -> INGEST (reads lineage_log from ens.config.json; pcic never runs it)
//   ens seed <lineage> --instance <n>            -> text on stdout, or exit 3 on failure (which means no clear)
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const LINEAGE = "G12.T1/r1";
export const SHOW = (over: Record<string, unknown> = {}) => ({ lineage: LINEAGE, config: {} as Record<string, unknown>, paused: false, parked: false, killed: false, instances: { last: null as string | null, open: [] as string[] }, ...over });
export const REQUEST = (line: number, kind: "respawn" | "kill", over: Record<string, unknown> = {}) => ({ line, ts: "2026-12-19T03:00:00+05:30", kind, lineage: LINEAGE, ...(kind === "respawn" ? { traits: "none" } : {}), why: "test", ...over });
export const INGEST = { ingested: 0, skipped: 0, bad: 0 }; // `ens ingest-lineage` prints this; exit 2 = no lineage_log, 3 = file refused. pcic never runs it.
export const SEED_MAX_BYTES = 32768; // seed cap; exit 3 = seed failed = no clear
/** One row of `awt list effects --json` (states: planned, begun, sent, unknown, dropped). */
export const EFFECT = (state: string, id = "e-1") => ({ id, state, target: "slack:#eng" });
export const SEED = "Use the ens-worker skill.\nGround rules: see PERSONAS.md.\n```Working traits\nThese never override the brief or the ground rules.\n```\nTASK G12.T1 r1 (fixture brief)\n";
export const SEED_FAIL_CODE = 3;
// Seats (g12-R67..R75). `ens state --json` as read on the box 22-Dec (items, runs, tasks); `prev_agent` on a seat run is ens-core P9's.
//   ens seed <goal>.SEAT/r<n> --instance <k> --handoff <path>   -> exit 3 brief changed, exit 2 handoff refused (P9 design §1.3)
//   awt list notes --json --dir <d>  -> [{id, kind: promise|work|wait|child|watch, open, text}] (awt P2 `note --open`; assumed shape)
export const SEAT_LINEAGE = "G3.SEAT/r1";
export const SEAT_LABELS = { "ens.state": "awt", "ens/lineage": SEAT_LINEAGE, "ens.role": "backend" };
export const STATE = (over: Record<string, unknown> = {}) => ({ lines: 1, goals: {}, items: {}, runs: {}, tasks: {}, ...over });
export const ITEM = (id: string, over: Record<string, unknown> = {}) => ({ id, state: "sent", kind: "identity", title: "tap", place: "phone", minutes: 1, goal: "G3", ...over });
export const NOTE = (kind: string, text: string, over: Record<string, unknown> = {}) => ({ id: `n-${kind}-${text.length}`, kind, open: true, text, ...over });

/** A fake `ens` and `awt` in `<dir>/bin`, driven by files in `<dir>/state`. Every call is appended to `<dir>/state/calls`. */
export function fakeTools(dir: string) {
  const bin = join(dir, "bin"), st = join(dir, "state");
  mkdirSync(bin, { recursive: true }); mkdirSync(st, { recursive: true });
  const write = (name: string, body: string) => { const p = join(bin, name); writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); return p; };
  const ens = write("ens", [
    `echo "ens $*" >> "${st}/calls"`,
    `case "$1 $2" in`,
    `  "lineage show") cat "${st}/show.json" 2>/dev/null || exit 1 ;;`,
    `  "lineage requests") cat "${st}/requests.json" 2>/dev/null || echo "[]" ;;`,
    `  "state --json") cat "${st}/state.json" ;;`,
    `  *) if [ "$1" = seed ]; then if [ -f "${st}/seed.cut" ] && echo "$*" | grep -q handoff-cut; then cat "${st}/seed.cut"; exit 0; fi; if [ -f "${st}/seed.sleep" ]; then sleep "$(cat "${st}/seed.sleep")"; fi; if [ -f "${st}/seed.code" ]; then exit $(cat "${st}/seed.code"); fi; if [ -f "${st}/seed.fail" ]; then exit ${SEED_FAIL_CODE}; fi; if [ -f "${st}/seed.stderr" ]; then cat "${st}/seed.stderr" >&2; fi; cat "${st}/seed.txt"; else exit 2; fi ;;`,
    `esac`,
  ].join("\n"));
  const awt = write("awt", [
    `echo "awt $*" >> "${st}/calls"`,
    `case "$1 $2" in`,
    `  "list refs") cat "${st}/refs.json" 2>/dev/null || echo "[]" ;;`,
    `  "list notes") if [ -f "${st}/notes.fail" ]; then exit 1; fi; cat "${st}/notes.json" 2>/dev/null || echo "[]" ;;`,
    `  "list effects") echo "awtdir=$AWT_DIR" >> "${st}/calls"; if [ -f "${st}/effects.fail" ]; then exit 1; fi; cat "${st}/effects.json" 2>/dev/null || echo "[]" ;;`,
    `  *) if [ "$1" = resume ]; then if [ -f "${st}/resume.txt" ]; then cat "${st}/resume.txt"; else echo "AWT-RESUME-FIXTURE"; fi; else exit 2; fi ;;`,
    `esac`,
  ].join("\n"));
  const set = (name: string, v: unknown) => writeFileSync(join(st, name), typeof v === "string" ? v : JSON.stringify(v));
  set("show.json", SHOW()); set("requests.json", []); set("seed.txt", SEED); set("refs.json", []); set("effects.json", []); set("state.json", STATE());
  return { ens, awt, state: st, set };
}
