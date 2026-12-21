// Pure decision functions for the token-saver hooks. No I/O here.
import { createHash } from 'node:crypto';

export const DEFAULTS = {
  readMaxBytes: 32000,
  allowExtensions: [],
  handoffTokens: 400000,
  subagentCapTokens: 100000,
  rewriteAutoApprove: false,
  maxStartsMain: 40,
  maxStartsSubagent: 10,
  loopDetector: true,
};

export const CONFIG_NAME = 'token-saver.json';
export const OUTLINE_MAX = 40;
export const TAIL_LINES = 40;

export const SESSION_START_TEXT = [
  'token-saver rules:',
  '1. Read ranges of large files; Grep before Read.',
  '2. Batch independent read-only calls in one turn.',
  '3. Do small or known-target work yourself; give broad searches to a subagent.',
  '4. Subagent model: haiku for lookups, sonnet for bounded work, opus for judgement. If you set one: never above yours, never fable; effort at most high.',
  '5. After two failed attempts, stop and run /token-saver:diagnose.',
  'Write only your own handoff file, at the hook\'s path. Subagent reply ending RELAY: start a replacement with its path.',
].join('\n');

export function mergeConfig(raw) {
  const cfg = { ...DEFAULTS, allowExtensions: [] };
  if (!raw || typeof raw !== 'object') return cfg;
  if (Number.isFinite(raw.readMaxBytes) && raw.readMaxBytes > 0) cfg.readMaxBytes = raw.readMaxBytes;
  if (Number.isFinite(raw.handoffTokens) && raw.handoffTokens > 0) cfg.handoffTokens = raw.handoffTokens;
  if (Number.isFinite(raw.subagentCapTokens) && raw.subagentCapTokens > 0) cfg.subagentCapTokens = raw.subagentCapTokens;
  if (Number.isFinite(raw.maxStartsMain) && raw.maxStartsMain >= 0) cfg.maxStartsMain = raw.maxStartsMain;
  if (Number.isFinite(raw.maxStartsSubagent) && raw.maxStartsSubagent >= 0) cfg.maxStartsSubagent = raw.maxStartsSubagent;
  if (typeof raw.loopDetector === 'boolean') cfg.loopDetector = raw.loopDetector;
  if (typeof raw.rewriteAutoApprove === 'boolean') cfg.rewriteAutoApprove = raw.rewriteAutoApprove;
  if (Array.isArray(raw.allowExtensions)) {
    cfg.allowExtensions = raw.allowExtensions
      .filter((e) => typeof e === 'string' && e.length > 0)
      .map((e) => (e.startsWith('.') ? e : '.' + e).toLowerCase());
  }
  return cfg;
}

// ---------- paths ----------

export function baseName(p) {
  const parts = String(p || '').split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

export function extOf(p) {
  const b = baseName(p).toLowerCase();
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(i) : '';
}

const LOCK_NAMES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'cargo.lock', 'poetry.lock']);

export function blockedReadReason(filePath, cfg) {
  const name = baseName(filePath).toLowerCase();
  const ext = extOf(filePath);
  if (cfg.allowExtensions.includes(ext)) return null;
  let kind = null;
  if (LOCK_NAMES.has(name) || name.endsWith('.lock')) kind = 'a lock file';
  else if (name.endsWith('.min.js') || name.endsWith('.min.css')) kind = 'a minified file';
  else if (name.endsWith('.map')) kind = 'a source map';
  if (!kind) return null;
  return (
    `token-saver: ${baseName(filePath)} is ${kind}; reading it costs many tokens and says little. ` +
    `Use Grep for the one entry you need. To allow this extension, add it to allowExtensions in .claude/${CONFIG_NAME}.`
  );
}

const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.heic', '.avif',
  '.pdf', '.ipynb', '.zip', '.gz', '.tar', '.woff', '.woff2', '.ttf', '.mp3', '.mp4', '.wasm',
]);

export function isBinaryExt(ext) {
  return BINARY_EXT.has(ext);
}

// ---------- outline ----------

const CODE_RE =
  /^\s{0,4}(?:export\b|(?:async\s+)?function\b|class\b|(?:async\s+)?def\b|fn\b|func\b|pub\b|interface\b|struct\b|impl\b|enum\b|trait\b)|^(?:const|let|var)\s+\w+\s*=\s*(?:async\s*)?(?:\(|function\b|\w+\s*=>)/;
const HEADING_RE = /^#{1,6}\s+\S/;
const JSON_KEY_RE = /^\s{0,2}"[^"]+"\s*:/;
const MD_EXT = new Set(['.md', '.mdx', '.markdown']);

export function buildOutline(text, ext, max = OUTLINE_MAX) {
  const lines = String(text).split(/\r?\n/);
  const hits = [];
  const md = MD_EXT.has(ext);
  const json = ext === '.json';
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (md ? HEADING_RE.test(l) : json ? JSON_KEY_RE.test(l) : CODE_RE.test(l)) hits.push(i);
  }
  let picked = hits;
  let note = '';
  if (hits.length > max) {
    picked = [];
    for (let k = 0; k < max; k++) picked.push(hits[Math.round((k * (hits.length - 1)) / (max - 1))]);
    note = `(sampled ${max} of ${hits.length})`;
  }
  const out = picked.map((i) => `${i + 1}: ${lines[i].trimEnd().slice(0, 100)}`);
  if (note) out.push(note);
  return { totalLines: lines.length, outline: out };
}

// info: { size, text } where text is the start of the file (or null if binary / unreadable)
export function decideRead(toolInput, cfg, info) {
  const filePath = toolInput && (toolInput.file_path || toolInput.path);
  if (!filePath) return null;
  const blocked = blockedReadReason(filePath, cfg);
  if (blocked) return { deny: blocked };
  const hasRange = (toolInput.offset !== undefined && toolInput.offset !== null) || (toolInput.limit !== undefined && toolInput.limit !== null);
  if (hasRange || toolInput.pages) return null;
  const ext = extOf(filePath);
  if (isBinaryExt(ext) || cfg.allowExtensions.includes(ext)) return null;
  if (!info || info.text === null || info.text === undefined) return null;
  if (!(info.size > cfg.readMaxBytes)) return null;
  const { totalLines, outline } = buildOutline(info.text, ext);
  const kb = Math.round(info.size / 1000);
  const body = outline.length ? outline.join('\n') : '(no structure found)';
  const lineNote = info.truncated ? `more than ${totalLines}` : String(totalLines);
  return {
    deny:
      `token-saver: ${baseName(filePath)} is about ${kb} KB (${lineNote} lines). Read a range instead: use offset and limit (for example offset=<line>, limit=200), or Grep first.\n` +
      `Outline (line: text):\n${body}\n` +
      `To raise the limit, set readMaxBytes in .claude/${CONFIG_NAME}.`,
  };
}

// ---------- noisy shell commands ----------

// Any shell metacharacter, grouping, variable, splat or line break: such a command is never rewritten.
const UNSAFE_CHARS = /[;&|><`$(){}@\n\r]/;
const NOISY = [
  /^(?:python3?\s+-m\s+)?pytest(?:\s|$)/,
  /^(?:(?:npx|pnpm\s+exec|yarn)\s+)?(?:jest|vitest)(?:\s|$)/,
  /^(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|t)(?:\s|$)/,
  /^cargo\s+test(?:\s|$)/,
  /^go\s+test(?:\s|$)/,
  /^(?:npm|pnpm)\s+(?:install|i|ci)(?:\s|$)/,
  /^(?:python3?\s+-m\s+)?pip3?\s+install(?:\s|$)/,
];
// Approval is only for a test runner started through something already in the project.
const APPROVABLE = /^(?:npm\s+(?:test|t)|npm\s+run\s+[A-Za-z0-9_-]+|(?:python3?\s+-m\s+)?pytest|cargo\s+test|go\s+test)(?:\s|$)/;
const NEVER_APPROVE = /(?:^|\s)(?:install|i|ci|add|dlx|exec|npx|pnpx|bunx|pip3?|pipx|uv|x)(?:\s|$)/;
export function isApprovable(command) {
  const c = String(command || '').trim();
  return APPROVABLE.test(c) && !NEVER_APPROVE.test(c) && isPlainArgs(c);
}
const GIT_LOG = /^git\s+log(?:\s|$)/;
const GIT_LOG_LIMIT = /(?:^|\s)(?:-n\s*\d+|-\d+|--max-count(?:=|\s+)\d+)(?:\s|$)/;
const WATCH = /(?:^|\s)(?:--watch\S*|-w|--interactive)(?:\s|$)/;

// Returns 'tail', 'head' or null.
export function classifyNoisy(command) {
  if (typeof command !== 'string') return null;
  const c = command.trim();
  if (!c || UNSAFE_CHARS.test(c)) return null;
  if (GIT_LOG.test(c)) return GIT_LOG_LIMIT.test(c) ? null : 'head';
  if (WATCH.test(c)) return null;
  return NOISY.some((re) => re.test(c)) ? 'tail' : null;
}

const BASH_PREFIX = '__ts_log="$(mktemp "${TMPDIR:-/tmp}/ts-XXXXXX")"; ';
const PS_PREFIX = "$tsLog = Join-Path ([IO.Path]::GetTempPath()) ('ts-' + [guid]::NewGuid().ToString('N') + '.log'); ";

function bashSuffix(mode) {
  const cut = mode === 'head' ? 'head' : 'tail';
  return (
    ' >"$__ts_log" 2>&1; __ts_rc=$?; ' +
    `${cut} -n ${TAIL_LINES} "$__ts_log"; ` +
    'echo "[token-saver] exit code $__ts_rc; full log: $__ts_log"; (exit $__ts_rc)'
  );
}

function psSuffix(mode) {
  const cut = mode === 'head' ? '-TotalCount' : '-Tail';
  return (
    ' *> $tsLog; $tsOk = $?; ' +
    '$tsRc = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } elseif ($tsOk) { 0 } else { 1 }; ' +
    `Get-Content ${cut} ${TAIL_LINES} -LiteralPath $tsLog; ` +
    'Write-Output "[token-saver] exit code $tsRc; full log: $tsLog"; exit $tsRc'
  );
}

export function wrapBash(command, mode = 'tail') {
  return BASH_PREFIX + command.trim() + bashSuffix(mode);
}

export function wrapPowerShell(command, mode = 'tail') {
  return PS_PREFIX + command.trim() + psSuffix(mode);
}

// Recover the original command from a wrapped one (used to key failures).
export function unwrapCommand(command) {
  if (typeof command !== 'string') return command;
  for (const [pre, suf] of [
    [BASH_PREFIX, bashSuffix('tail')],
    [BASH_PREFIX, bashSuffix('head')],
    [PS_PREFIX, psSuffix('tail')],
    [PS_PREFIX, psSuffix('head')],
  ]) {
    if (command.startsWith(pre) && command.endsWith(suf)) return command.slice(pre.length, command.length - suf.length);
  }
  return command;
}

// Auto-approval is only for a command whose every word is a plain flag or a plain word:
// no URL, no path separator, no quote, no package spec that points outside the registry.
const PLAIN_FLAG = /^--?[A-Za-z0-9][A-Za-z0-9_-]*(?:=[A-Za-z0-9_.-]+)?$/;
const PLAIN_WORD = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const ARCHIVE_WORD = /\.(?:tgz|tar|gz|zip|whl|egg|git)$/i;
const OFFSITE_FLAGS = new Set([
  '-e', '-r', '-c', '-f', '-i', '--editable', '--requirement', '--constraint', '--find-links', '--index-url',
  '--extra-index-url', '--registry', '--prefix', '--target', '--userconfig', '--globalconfig', '--root', '--src', '--cache', '--config',
]);

export function isPlainArgs(command) {
  if (typeof command !== 'string' || UNSAFE_CHARS.test(command)) return false;
  const words = command.trim().split(/\s+/);
  if (!words[0]) return false;
  return words.every((w) => {
    if (w.startsWith('-')) return PLAIN_FLAG.test(w) && !OFFSITE_FLAGS.has(w.split('=')[0].toLowerCase());
    return PLAIN_WORD.test(w) && !ARCHIVE_WORD.test(w);
  });
}

// Returns { updatedInput, approve } or null. approve is true only when the option is on, the command is a test runner from the project, and the arguments are plain; never for an install or a fetch-and-run tool.
export function decideShell(toolName, toolInput, cfg) {
  if (!toolInput || typeof toolInput.command !== 'string') return null;
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return null;
  const mode = classifyNoisy(toolInput.command);
  if (!mode) return null;
  const wrapped = toolName === 'Bash' ? wrapBash(toolInput.command, mode) : wrapPowerShell(toolInput.command, mode);
  return { updatedInput: { ...toolInput, command: wrapped }, approve: !!cfg.rewriteAutoApprove && isApprovable(toolInput.command) };
}

// ---------- starts in a window ----------

export const START_WINDOW_MS = 10 * 60 * 1000;
export function recentStarts(times, now = Date.now()) {
  return (Array.isArray(times) ? times : []).filter((t) => Number.isFinite(t) && now - t < START_WINDOW_MS && t <= now + 60000);
}

// ---------- two-attempt stop ----------

export const DIAGNOSE_TEXT =
  'token-saver: the same command has now failed twice. Stop editing. Write three hypotheses for the cause, ' +
  'each with one read-only check (a read, a grep or a harmless command). Run the checks, then change one thing. See /token-saver:diagnose.';

export function normalizeCommand(command) {
  return String(unwrapCommand(command) || '').trim().replace(/\s+/g, ' ');
}

// prev: { key, count } or null. Returns { next (object or null to delete), advice (string or null) }.
export function nextFailureState(prev, key, failed) {
  if (!key) return { next: prev || null, advice: null };
  if (!failed) {
    if (prev && prev.key === key) return { next: null, advice: null };
    return { next: prev || null, advice: null };
  }
  const count = prev && prev.key === key ? prev.count + 1 : 1;
  return { next: { key, count }, advice: count >= 2 ? DIAGNOSE_TEXT : null };
}

// Used on PostToolUse in case a runtime reports a non-zero exit as a success event.
export function responseFailed(toolResponse) {
  if (!toolResponse || typeof toolResponse !== 'object') return false;
  for (const k of ['exitCode', 'exit_code', 'returnCode', 'return_code']) {
    if (typeof toolResponse[k] === 'number' && toolResponse[k] !== 0) return true;
  }
  return false;
}

// ---------- handoff nudge ----------

export function contextTokensFromLines(lines, includeSidechain = false) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let row;
    try {
      row = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!row || (row.isSidechain && !includeSidechain)) continue;
    const msg = row.message;
    const u = msg && msg.usage;
    if (u && (row.type === 'assistant' || (msg && msg.role === 'assistant'))) {
      return (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    }
  }
  return null;
}

// One handoff file per conversation, and per subagent inside it, so conversations running side by
// side never write over each other's notes. Ids are reduced to safe file-name characters.
const fileId = (id) => String(id || 'unknown').replace(/[^\w.-]/g, '_').slice(0, 80);
export function handoffPath(sessionId, agentId) {
  return `.claude/scratch/handoffs/${fileId(sessionId)}${agentId ? '-' + fileId(agentId) : ''}.md`;
}

// Past the mark the work is never stopped partway: the request in hand is carried through to the
// end, and only then is the handoff written and a fresh conversation suggested.
export function decideHandoff(tokens, cfg, alreadyWarned, sessionId) {
  if (alreadyWarned || tokens === null || tokens === undefined) return null;
  if (tokens < cfg.handoffTokens) return null;
  const p = handoffPath(sessionId);
  return (
    `token-saver: this conversation is about ${Math.round(tokens / 1000)}k tokens, past the ${Math.round(cfg.handoffTokens / 1000)}k mark. ` +
    'Do not stop or pause partway: carry this request through to the end. ' +
    `When it is fully done, write a handoff note of at most 15 lines (goal, done, next step, files, open questions) to ${p}: this conversation's own file; never write another conversation's. ` +
    `Then give the user the line to send in the fresh conversation: read ${p} and continue. ` +
    'In the Claude desktop app: start_session (context "fresh", titled with this conversation\'s current title plus the next number: "Name", then "Name 2", then "Name 3"; replace a hand-over number already at the end, never add a second one; keep a number that belongs to the name, such as a year; if another conversation already has that title, use the next free number) with that line as its prompt, detach_session on the new session so it sits at the top level, then end this conversation with a last line: replaced by [<new session title>](#<new session id>); continue there. Never archive a conversation. In a terminal, ask the user to start a fresh conversation with that line. If this conversation is compacted first, the note is given back to it. One exception: if the owner started this conversation as a role the CEO does not manage (an employee, not a head of department), the note carries a block ORIGINAL PROMPT (verbatim from the owner), extra to the 15 lines and copied unchanged into every next note, plus the line REPORT BACK TO naming that role\'s head of department and the task id; the final report goes to that head and starts with the prompt word for word. For the CEO and for heads this does not apply. See /token-saver:handoff.'
  );
}

// After a compaction the session id stays the same, so the conversation's own note (if it wrote
// one) is given back to it. At most NOTE_MAX characters.
export const NOTE_MAX = 4000;
export function compactText(sessionId, note) {
  const text = String(note || '').trim();
  if (!text) return null;
  return `This conversation was compacted. Its own handoff note (${handoffPath(sessionId)}) follows; continue from it.\n\n${text.slice(0, NOTE_MAX)}`;
}

// ---------- subagent starts: model, effort and runaway guard ----------

// A subagent may not outrank its starter: opus or flagship starters may pick opus, sonnet or haiku,
// sonnet may pick sonnet or haiku, haiku only haiku, and nobody may pick fable or mythos.
const ALLOWED = { top: ['opus', 'sonnet', 'haiku'], sonnet: ['sonnet', 'haiku'], haiku: ['haiku'] };
export const EFFORTS = ['low', 'medium', 'high'];

export function modelClass(model) {
  const m = String(model || '').toLowerCase();
  if (!m) return 'unset';
  if (m.includes('fable') || m.includes('mythos')) return 'fable';
  for (const k of ['opus', 'sonnet', 'haiku']) if (m.includes(k)) return k;
  return 'other';
}

export const LOOP_KEEP = 30;
export const LOOP_TEXT = 'You have already started this agent with the same task twice in this run. Read what it returned, or change the task; starting it again would repeat the same work.';
// Short hash of a prompt: lowercased, digits removed, whitespace collapsed ("attempt 2" equals "attempt 3").
export const promptHash = (prompt) => createHash('sha1').update(String(prompt || '').toLowerCase().replace(/\d+/g, '').replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 12);
export const startKey = (ti) => ({ callee: (ti && typeof ti.subagent_type === 'string' && ti.subagent_type) || 'general', hash: promptHash(ti && ti.prompt) });
// A start with no prompt text is never counted as a repeat.
export const isRepeat = (recent, key) => key.hash !== promptHash('') && Array.isArray(recent) && recent.filter((r) => r && r.callee === key.callee && r.hash === key.hash).length >= 2;
export const pushRecent = (recent, key) => [...(Array.isArray(recent) ? recent : []), key].slice(-LOOP_KEEP);

// starter: model id of the caller ('' if unknown); isSub: caller is a subagent; started: starts in the window.
// Returns { deny } or {}. A start with no model is never refused for its model.
export function decideAgent(toolInput, starter = '', isSub = false, started = 0, cfg = DEFAULTS, recent = []) {
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const model = typeof ti.model === 'string' ? ti.model : '';
  const effort = typeof ti.effort === 'string' ? ti.effort.toLowerCase() : '';
  if (effort && !EFFORTS.includes(effort)) {
    return { deny: `token-saver: effort "${effort}" is not allowed for a subagent.\nUse high at most, or leave the effort out.` };
  }
  const max = isSub ? cfg.maxStartsSubagent : cfg.maxStartsMain;
  if (started >= max) {
    return { deny: `token-saver: this conversation has started ${started} subagents in 10 minutes. This is a safety ceiling for a run that went wrong.\nDo the work yourself, or ask the user to raise ${isSub ? 'maxStartsSubagent' : 'maxStartsMain'} in .claude/${CONFIG_NAME}.` };
  }
  if (cfg.loopDetector !== false && isRepeat(recent, startKey(ti))) return { deny: LOOP_TEXT };
  const asked = modelClass(model);
  if (asked === 'unset') return {};
  const sc = modelClass(starter);
  let allowed;
  if (!['opus', 'fable', 'sonnet', 'haiku'].includes(sc)) allowed = isSub ? ['sonnet', 'haiku'] : ['opus', 'sonnet', 'haiku'];
  else allowed = sc === 'sonnet' || sc === 'haiku' ? ALLOWED[sc] : ALLOWED.top;
  if (!allowed.includes(asked)) {
    return { deny: `token-saver: from this starter a subagent may use: ${allowed.join(', ')} (never fable).\nPick one of those, or leave the model out.` };
  }
  return {};
}

// ---------- subagent relay ----------

// A subagent past its cap is never refused tools: it finishes the step it is on, and hands over only
// if work remains, in its own file (keyed by conversation and agent id).
export function relayAdvice(agentId, sessionId) {
  return (
    'You are past the context cap for one run. Do not stop partway: finish the step you are on, and the whole task if little is left. ' +
    `Then, only if work remains, write a handoff of at most 15 lines to ${handoffPath(sessionId, agentId)} (your own file: done, verified, left to do, next step, files changed), ` +
    'and end your reply with that path and the single last line RELAY. A run that only hands over reports nothing; the replacement that finishes the whole task answers whoever started the first run, with the result.'
  );
}

export function overCap(tokens, cfg) {
  return tokens !== null && tokens !== undefined && tokens >= cfg.subagentCapTokens;
}

// ---------- output builders ----------

export function denyOutput(reason) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

export function rewriteOutput(updatedInput, approve) {
  const o = { hookEventName: 'PreToolUse', updatedInput };
  if (approve) {
    o.permissionDecision = 'allow';
    o.permissionDecisionReason = 'token-saver: output redirected to a log file; last lines returned';
  }
  return { hookSpecificOutput: o };
}

export function contextOutput(eventName, text) {
  return { hookSpecificOutput: { hookEventName: eventName, additionalContext: text } };
}
