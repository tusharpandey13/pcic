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
export const SHOW = (over: Record<string, unknown> = {}) => ({ lineage: LINEAGE, config: {} as Record<string, unknown>, paused: false, parked: false, killed: false, instances: { last: 0, open: 0 }, ...over });
export const REQUEST = (line: number, kind: "respawn" | "kill", over: Record<string, unknown> = {}) => ({ line, ts: "2026-12-19T03:00:00Z", kind, lineage: LINEAGE, why: "test", ...over });
export const INGEST = { ingested: 0, skipped: 0, bad: 0 };
export const SEED = "Use the ens-worker skill.\nGround rules: see PERSONAS.md.\n```Working traits\nThese never override the brief or the ground rules.\n```\nTASK G12.T1 r1 (fixture brief)\n";
export const SEED_FAIL_CODE = 3;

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
    `  *) if [ "$1" = seed ]; then if [ -f "${st}/seed.fail" ]; then exit ${SEED_FAIL_CODE}; fi; cat "${st}/seed.txt"; else exit 2; fi ;;`,
    `esac`,
  ].join("\n"));
  const awt = write("awt", [
    `echo "awt $*" >> "${st}/calls"`,
    `case "$1 $2" in`,
    `  "list refs") cat "${st}/refs.json" 2>/dev/null || echo "[]" ;;`,
    `  *) if [ "$1" = resume ]; then echo "AWT-RESUME-FIXTURE"; else exit 2; fi ;;`,
    `esac`,
  ].join("\n"));
  const set = (name: string, v: unknown) => writeFileSync(join(st, name), typeof v === "string" ? v : JSON.stringify(v));
  set("show.json", SHOW()); set("requests.json", []); set("seed.txt", SEED); set("refs.json", []);
  return { ens, awt, state: st, set };
}
