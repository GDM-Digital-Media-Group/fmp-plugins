// UserPromptSubmit hook for the fmp plugin: the ticket hint.
//
// It does nothing until the session-start hook has written this session's
// ticket cache, which happens only once the plugin is signed in. Then, when a
// prompt names a ticket (ABC-123, or the folder's own Ticket pattern) that was
// not asked about yet this session, it asks FixMyPrompt how many earlier notes
// the folder has for it, through ../scripts/tickets.mjs. It sends only the
// ticket refs and the folder name, never the prompt text. When a ticket has
// earlier notes it adds one line telling Claude to call what_changed.
//
// Each ticket is asked about at most once per session, whatever the answer.
// Any failure or a slow answer means no output and exit 0.
import { readPluginFile } from "../scripts/context.mjs";
import { fetchCounts, findTickets, hintLines, readCache, writeCache } from "../scripts/tickets.mjs";

const STDIN_WAIT_MS = 500;
const MAX_STDIN_CHARS = 1_000_000;

/** The hook input as an object, or null when stdin is missing, slow, too big or not JSON. */
function readInput() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve(null);
    let raw = "";
    let done = false;
    let tooBig = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.pause();
      if (tooBig) return resolve(null);
      try {
        const v = JSON.parse(raw);
        resolve(v && typeof v === "object" ? v : null);
      } catch {
        resolve(null);
      }
    };
    const timer = setTimeout(finish, STDIN_WAIT_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => {
      raw += c;
      if (raw.length > MAX_STDIN_CHARS) {
        tooBig = true;
        finish();
      }
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

async function hint() {
  const input = await readInput();
  if (!input || typeof input.session_id !== "string" || typeof input.prompt !== "string") return "";
  const cache = readCache(input.session_id);
  if (!cache) return "";
  const refs = findTickets(input.prompt, { where: "prompt", patterns: cache.patterns }).filter((r) => !cache.sent.includes(r));
  if (refs.length === 0) return "";
  const signIn = readPluginFile();
  if (!signIn) return "";
  const counts = await fetchCounts({ file: signIn, folder: cache.folder, refs, timeoutMs: 2000 });
  writeCache(input.session_id, { folder: cache.folder, patterns: cache.patterns, sent: [...cache.sent, ...refs] });
  return hintLines(refs, counts).join("\n");
}

try {
  const additionalContext = await hint();
  if (additionalContext) {
    const out = { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } };
    process.stdout.write(JSON.stringify(out) + "\n");
  }
} catch {
  // Never block a prompt over this hook.
}
process.exit(0);
