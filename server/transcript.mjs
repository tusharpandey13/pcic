// Tail parser for Claude Code transcripts, shared by the hook and the plugin. Reads at most the last 2 MB.
import { open } from "node:fs/promises";
import { num } from "./common.mjs";

export const TAIL_BYTES = 2 * 1024 * 1024;

/** The last `max` bytes as complete lines. A non-regular file, an unreadable file or an error gives []. */
export async function tailLines(path, max = TAIL_BYTES) {
  let fh;
  try {
    fh = await open(path, "r");
    const st = await fh.stat();
    if (!st.isFile()) return [];
    const start = Math.max(0, st.size - max);
    const buf = Buffer.alloc(Math.min(st.size, max));
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    let text = buf.toString("utf8", 0, bytesRead);
    if (start > 0) text = text.slice(text.indexOf("\n") + 1); // drop the partial first line
    return text.split("\n").filter((l) => l.startsWith("{"));
  } catch { return []; } finally { try { await fh?.close(); } catch {} }
}

const ms = (t) => { const v = typeof t === "number" ? t : Date.parse(t); return Number.isFinite(v) ? v : null; };

/**
 * What the rules need from a transcript tail:
 * last: newest non-sidechain assistant entry with usage {uuid, at, model, contextTokens}
 * ttlObserved: 3600 / 300 from the newest request that wrote cache, else null
 * boundary: newest compact_boundary {at, pre, post}, or null
 */
export function scan(lines) {
  let last = null, ttlObserved = null, boundary = null;
  for (const l of lines) {
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (!e || typeof e !== "object") continue;
    if (e.type === "system" && e.subtype === "compact_boundary") {
      const at = ms(e.timestamp);
      if (at !== null) boundary = { at, pre: num(e.compactMetadata?.preTokens), post: num(e.compactMetadata?.postTokens) };
      continue;
    }
    if (e.type !== "assistant" || e.isSidechain || e.message?.model === "<synthetic>") continue; // stand-ins for errors carry zero usage
    const u = e.message?.usage;
    if (!u || typeof u !== "object") continue;
    const at = ms(e.timestamp);
    const parts = [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens].map((x) => (x === undefined ? 0 : num(x)));
    const ctx = parts.some((x) => x === null) ? null : parts[0] + parts[1] + parts[2];
    last = { outputTokens: u.output_tokens === undefined ? 0 : num(u.output_tokens), text: Array.isArray(e.message?.content) ? e.message.content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("") : typeof e.message?.content === "string" ? e.message.content : "", uuid: typeof e.uuid === "string" ? e.uuid : null, at, model: typeof e.message?.model === "string" ? e.message.model : null, contextTokens: ctx };
    const cc = u.cache_creation;
    if (cc && typeof cc === "object") {
      if (num(cc.ephemeral_1h_input_tokens) > 0) ttlObserved = 3600;
      else if (num(cc.ephemeral_5m_input_tokens) > 0) ttlObserved = 300;
    }
  }
  if (last && boundary && last.at !== null && boundary.at > last.at) last = { ...last, contextTokens: boundary.post }; // the context shrank after this entry
  return { last, ttlObserved, boundary };
}

export const readTail = async (path) => scan(await tailLines(path));

/**
 * G12 (SPEC g12-R58): token use of the non-sidechain assistant entries newer than `sinceMs`, for the per-turn sums of the end event.
 * Claude Code writes one entry per content block, each carrying the same message's usage, so entries are counted once per
 * `message.id` (the newest entry of a message wins; an entry without an id counts on its own).
 * Returns {input, output, cache_read, cache_write, write1h, newest, model, entries}; `newest` is the newest counted time (the next cursor).
 */
export function usageSince(lines, sinceMs) {
  const byMsg = new Map();
  let n = 0;
  for (const l of lines) {
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (!e || e.type !== "assistant" || e.isSidechain || e.message?.model === "<synthetic>") continue;
    const u = e.message?.usage, at = ms(e.timestamp);
    if (!u || typeof u !== "object" || at === null || at <= sinceMs) continue;
    byMsg.set(typeof e.message?.id === "string" ? e.message.id : `#${n++}`, { u, at, model: typeof e.message?.model === "string" ? e.message.model : null });
  }
  const out = { input: 0, output: 0, cache_read: 0, cache_write: 0, write1h: 0, newest: null, model: null, entries: byMsg.size };
  for (const { u, at, model } of byMsg.values()) {
    out.input += num(u.input_tokens) ?? 0; out.output += num(u.output_tokens) ?? 0;
    out.cache_read += num(u.cache_read_input_tokens) ?? 0; out.cache_write += num(u.cache_creation_input_tokens) ?? 0;
    out.write1h += num(u.cache_creation?.ephemeral_1h_input_tokens) ?? 0;
    if (out.newest === null || at > out.newest) { out.newest = at; out.model = model ?? out.model; }
  }
  return out;
}

/** Text of the newest non-sidechain, non-meta user entry that carries text (tool results skipped), or null. */
export function lastUserText(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let e; try { e = JSON.parse(lines[i]); } catch { continue; }
    if (!e || e.type !== "user" || e.isSidechain || e.isMeta) continue;
    const c = e.message?.content;
    const t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((x) => x?.type === "text" && typeof x.text === "string").map((x) => x.text).join("") : "";
    if (t.trim()) return t;
  }
  return null;
}
