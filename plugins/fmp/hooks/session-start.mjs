// SessionStart hook for the fmp plugin. It runs at startup, resume, clear and
// after a compact.
//
// It only adds context: a line naming the folder, so Claude calls the fmp
// mem_index tool for it over the MCP connection it already has, then the
// live auto-save rule. The rule applies only when the fmp save_mem tool lists
// an auto_saved field, so a server without auto-save never gets lessons saved
// as ordinary memories.
//
// Until the plugin is signed in (/fmp:sign-in) it reads no files, holds no
// credentials and makes no network call: it only checks whether the sign-in
// file exists. Once signed in, it loads ../scripts/context.mjs, which asks
// FixMyPrompt for the person's company pages and session note for this
// folder, and puts that text first, followed by the session note rule.
// Signed in, it also loads ../scripts/tickets.mjs: it keeps the folder's
// Ticket patterns in a small per-session cache for the prompt hook, and when
// the git branch names a ticket with earlier notes, it adds one line saying so.
// It sends only the ticket refs and the folder name.
import path from "node:path";
import os from "node:os";
import { existsSync } from "node:fs";

const SIGNED_OUT_LINE = "Your FixMyPrompt plugin sign-in has ended. Run /fmp:sign-in to sign in again.";
const SOURCES = ["startup", "resume", "clear", "compact"];
// Claude Code moves any hook text over 10,000 characters into a file, so stay under it.
const MAX_CONTEXT_CHARS = 10_000;
const STDIN_WAIT_MS = 500;

function liveRule(name) {
  return [
    "Saving lessons on your own: do this only if the fmp save_mem tool lists an auto_saved field. If it does not, never save on your own.",
    "While you work, watch for a lesson: a mistake, then a correction (from the person, a failing test, a build error or the docs), then the version that worked.",
    "Typos and one-turn slips are not lessons.",
    "When a lesson completes, first call the fmp similar_mem tool; if the same lesson is already saved, do not save it again.",
    `Otherwise call save_mem with auto_saved "live", kind "note", project "${name}", and the lesson's title, use_when, steps, check and avoid.`,
    "Never include code over 10 lines, never secrets (passwords, keys or tokens), and never the conversation itself.",
    "Then say one line, Saved a lesson: <title>, and do not interrupt the work.",
    "If FMP answers that auto-save is off, stop saving lessons for this session.",
  ].join(" ");
}

function noteRule(name) {
  return [
    "Keeping a session note: do this only if the fmp save_note tool is listed.",
    `Keep one short note for this folder with save_note, folder "${name}": what you are doing, decisions made, fixes that worked and what is next.`,
    "Update it after each real milestone (a decision, a fix that worked, a change of direction), not every turn.",
    "Never include code, secrets or the conversation itself.",
    "Keep it under 1,200 characters.",
    "If this folder uses sub-projects, keep the current sub-project in the note.",
    "Do not mention the note unless asked.",
  ].join(" ");
}

function projectDir() {
  return path.resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd());
}

function folderName() {
  return path.basename(projectDir());
}

function todayText(name) {
  return (
    `This folder is ${name}. Before you start work, call the fmp mem_index tool ` +
    `with project "${name}" and use what it lists. ` + liveRule(name)
  );
}

function signInFile() {
  const base = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
  return path.join(base, "fmp", "plugin.json");
}

/** The hook input's source (startup when stdin is missing, slow or not JSON) and session id. */
function readInput() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve({ source: "startup", sessionId: null });
    let raw = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.pause();
      let source = "startup";
      let sessionId = null;
      try {
        const v = JSON.parse(raw);
        if (v && SOURCES.includes(v.source)) source = v.source;
        if (v && typeof v.session_id === "string") sessionId = v.session_id;
      } catch {
        // not JSON: startup
      }
      resolve({ source, sessionId });
    };
    const timer = setTimeout(finish, STDIN_WAIT_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => {
      raw += c;
      if (raw.length > 65_536) finish();
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

/**
 * The hint lines for tickets in the git branch that have earlier notes, or "".
 * Also saves the folder's Ticket patterns for the prompt hook and prunes old
 * session caches. Never throws.
 */
async function ticketHint(signIn, name, sessionId, patterns) {
  try {
    const t = await import("../scripts/tickets.mjs");
    t.pruneCache();
    const prev = t.readCache(sessionId);
    const sent = prev && prev.folder === name ? [...prev.sent] : [];
    let lines = [];
    const branch = t.gitBranch(projectDir());
    const refs = branch ? t.findTickets(branch, { where: "branch", patterns }).filter((r) => !sent.includes(r)) : [];
    if (refs.length > 0) {
      const counts = await t.fetchCounts({ file: signIn, folder: name, refs, timeoutMs: 2000 });
      lines = t.hintLines(refs, counts);
      if (counts) sent.push(...refs.filter((r) => counts[r] > 0));
    }
    t.writeCache(sessionId, { folder: name, patterns, sent });
    return lines.join("\n");
  } catch {
    return "";
  }
}

/** today's text, plus the signed-in parts when there is a sign-in. */
async function context(name) {
  const today = todayText(name);
  const file = signInFile();
  if (!existsSync(file)) return today;
  try {
    const { readPluginFile, fetchContext } = await import("../scripts/context.mjs");
    const signIn = readPluginFile(file);
    if (!signIn) return today;
    const { source, sessionId } = await readInput();
    const got = await fetchContext({ file: signIn, folder: name, source, timeoutMs: 3000 });
    if (!got) return today;
    if (got.signedOut) return `${today} ${SIGNED_OUT_LINE}`;
    const rest = `${today} ${noteRule(name)}`;
    const text = got.text.trim();
    const out = !text || text.length + 2 + rest.length > MAX_CONTEXT_CHARS ? rest : `${text}\n\n${rest}`;
    const hint = await ticketHint(signIn, name, sessionId, got.ticketPatterns ?? []);
    if (!hint || out.length + 2 + hint.length > MAX_CONTEXT_CHARS) return out;
    return `${out}\n\n${hint}`;
  } catch {
    return today;
  }
}

try {
  const name = folderName();
  if (name) {
    const additionalContext = await context(name);
    const out = { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } };
    process.stdout.write(JSON.stringify(out) + "\n");
  }
} catch {
  // Never block a session over this hook.
}
process.exit(0);
