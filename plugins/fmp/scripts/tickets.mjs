// Ticket hint helpers for the fmp plugin's hooks. Node built-ins only.
//
// findTickets spots ticket refs (ABC-123, #123 in a branch, or the project's
// own Ticket pattern) in a branch name or a prompt. fetchCounts asks only the
// stored sign-in base how many earlier notes this folder has for those refs.
// It sends the refs and the folder name, never the prompt text.
//
// A small cache per session, under fmp/tickets/ in the Claude folder, holds
// the folder, the project's Ticket patterns and the refs already asked about,
// so each ticket is asked about at most once per session.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { allowedBase, fmpDir } from "./context.mjs";

const MAX_TICKETS = 10;
const MAX_TICKET_CHARS = 64;
const MAX_SCAN_CHARS = 20_000;
const MAX_PATTERNS = 20;
const MAX_PATTERN_CHARS = 200;
const MAX_SENT = 500;
const MAX_CACHE_BYTES = 64 * 1024;
const MAX_BODY_CHARS = 16_000;
const CACHE_DAYS = 7;
const SESSION_ID = /^[A-Za-z0-9_-]{1,100}$/;

const REF = /\b[A-Z][A-Z0-9]{1,9}-\d{1,9}\b/g;
const HASH = /(?:^|[^\w&])#(\d{1,9})\b/g;
// A found ref must look like a ticket: no spaces, at most 64 characters and at
// least one digit. A broad Ticket pattern such as `.+` or `\w+` would otherwise
// turn prompt text into refs.
const TICKET_SHAPE = /^[A-Za-z0-9#_.\/-]{1,64}$/;

export function normalizeTicket(raw) {
  return String(raw).trim().toUpperCase().replace(/^#/, "");
}

/** The same refs, in the same order, as findTickets on the FixMyPrompt server. */
export function findTickets(text, o) {
  const s = String(text ?? "").slice(0, MAX_SCAN_CHARS);
  const patterns = Array.isArray(o?.patterns) ? o.patterns : [];
  const out = [];
  const add = (raw) => {
    const n = normalizeTicket(raw);
    if (n && TICKET_SHAPE.test(n) && /\d/.test(n) && !out.includes(n)) out.push(n);
  };
  for (const m of s.matchAll(REF)) add(m[0]);
  if (o?.where === "branch") for (const m of s.matchAll(HASH)) add(m[1]);
  for (const p of patterns) {
    try {
      if (typeof p !== "string") continue;
      for (const m of s.matchAll(new RegExp(p, "gu"))) if (m[0]) add(m[0]);
    } catch {
      // a bad pattern is skipped
    }
  }
  if (o?.where === "branch" && patterns.length > 0) {
    for (const seg of s.split("/")) {
      const lead = /^(\d{3,8})(?:\D|$)/.exec(seg);
      if (lead) add(lead[1]);
      const trail = /(?:^|\D)(\d{3,8})$/.exec(seg);
      if (trail) add(trail[1]);
    }
  }
  return out.slice(0, MAX_TICKETS);
}

/** Up to 20 pattern strings of at most 200 characters; anything else is dropped. */
export function cleanPatterns(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((p) => typeof p === "string" && p.length > 0 && p.length <= MAX_PATTERN_CHARS).slice(0, MAX_PATTERNS);
}

export function hookLine(ref, n) {
  return `FMP has ${n} earlier ${n === 1 ? "note" : "notes"} for ${ref}. Call what_changed before changing code.`;
}

function cacheDir() {
  return path.join(fmpDir(), "tickets");
}

/** The cache file for a session, or null when the session id does not look right. */
export function cacheFile(sessionId) {
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return null;
  return path.join(cacheDir(), `${sessionId}.json`);
}

/** The session's cache, or null when there is none or it does not look right. */
export function readCache(sessionId) {
  const file = cacheFile(sessionId);
  if (!file) return null;
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > MAX_CACHE_BYTES) return null;
    const v = JSON.parse(readFileSync(file, "utf8"));
    if (!v || typeof v !== "object" || typeof v.folder !== "string" || !v.folder) return null;
    const sent = Array.isArray(v.sent) ? v.sent.filter((s) => typeof s === "string").slice(0, MAX_SENT) : [];
    return { folder: v.folder, patterns: cleanPatterns(v.patterns), sent };
  } catch {
    return null;
  }
}

/** Writes the session's cache atomically, mode 0600. True when it was written. */
export function writeCache(sessionId, { folder, patterns, sent }) {
  const file = cacheFile(sessionId);
  if (!file) return false;
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(cacheDir(), { recursive: true, mode: 0o700 });
    const body = JSON.stringify({
      folder: String(folder),
      patterns: cleanPatterns(patterns),
      sent: [...new Set(Array.isArray(sent) ? sent : [])].slice(-MAX_SENT),
      at: new Date().toISOString(),
    });
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, file);
    return true;
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing to clean up
    }
    return false;
  }
}

/** Removes cache files not touched for 7 days. */
export function pruneCache(now = Date.now()) {
  try {
    const dir = cacheDir();
    for (const name of readdirSync(dir)) {
      if (!/^[A-Za-z0-9_-]{1,100}\.json(?:\.\d+\.tmp)?$/.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const st = lstatSync(file);
        if (st.isFile() && now - st.mtimeMs > CACHE_DAYS * 24 * 3600 * 1000) unlinkSync(file);
      } catch {
        // gone already
      }
    }
  } catch {
    // no cache folder yet
  }
}

/** The current git branch of dir, or null on any failure or a detached HEAD. */
export function gitBranch(dir) {
  try {
    const out = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out || out === "HEAD" || out.length > 500) return null;
    return out;
  } catch {
    return null;
  }
}

/**
 * How many earlier notes the folder has for each ref: { [ref]: n } on a 200
 * answer, null on anything else (another status, a bad body, a timeout).
 */
export async function fetchCounts({ file, folder, refs, timeoutMs = 2000 }) {
  try {
    const base = allowedBase(file?.base);
    if (!base || typeof file.secret !== "string" || typeof folder !== "string" || !folder) return null;
    const list = (Array.isArray(refs) ? refs : [])
      .filter((r) => typeof r === "string" && r.length > 0 && r.length <= MAX_TICKET_CHARS && !r.includes(","))
      .slice(0, MAX_TICKETS);
    if (list.length === 0) return null;
    const url = new URL("/api/plugin/tickets", base);
    url.searchParams.set("folder", folder.slice(0, 1000));
    url.searchParams.set("refs", list.join(","));
    const res = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${file.secret}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) return null;
    const raw = await res.text();
    if (raw.length > MAX_BODY_CHARS) return null;
    const body = JSON.parse(raw);
    if (!body || typeof body.counts !== "object" || body.counts === null) return null;
    const counts = {};
    for (const r of list) {
      const n = body.counts[r];
      counts[r] = typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    }
    return counts;
  } catch {
    return null;
  }
}

/** The hint lines for refs with at least one earlier note, in ref order. */
export function hintLines(refs, counts) {
  if (!counts) return [];
  return refs.filter((r) => counts[r] > 0).map((r) => hookLine(r, counts[r]));
}
