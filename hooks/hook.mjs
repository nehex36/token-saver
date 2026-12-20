// Entry point: node hook.mjs <Event>. Reads the hook JSON on stdin.
// Any internal error ends in exit 0 with no output.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  mergeConfig, decideRead, decideShell, normalizeCommand, nextFailureState, responseFailed,
  contextTokensFromLines, decideHandoff, decideAgent, startKey, pushRecent, overCap, relayAdvice,
  recentStarts, denyOutput, rewriteOutput, contextOutput, SESSION_START_TEXT, compactText, handoffPath, CONFIG_NAME,
} from './rules.mjs';

const MAX_TEXT = 2_000_000; // bytes read for an outline
const STATE_MAX_AGE = 7 * 864e5;

function done(out) {
  if (out === undefined || out === null || out === '') process.exit(0);
  const s = typeof out === 'string' ? out : JSON.stringify(out);
  process.stdout.write(s + '\n', () => process.exit(0));
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    const timer = setTimeout(() => resolve(Buffer.concat(chunks).toString('utf8')), 4000);
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')); });
    process.stdin.on('error', () => { clearTimeout(timer); resolve(''); });
  });
}

// Project root: CLAUDE_PROJECT_DIR when set, else the nearest folder above cwd that has
// .claude/token-saver.json, .claude/settings.json or .git; else cwd itself.
function projectRoot(cwd) {
  const env = process.env.CLAUDE_PROJECT_DIR;
  if (env && env.trim()) return path.resolve(env);
  const start = path.resolve(cwd || process.cwd());
  let dir = start;
  for (;;) {
    if ([`.claude/${CONFIG_NAME}`, '.claude/settings.json', '.git'].some((m) => fs.existsSync(path.join(dir, m)))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return start;
    dir = up;
  }
}

function loadConfig(cwd) {
  try {
    return mergeConfig(JSON.parse(fs.readFileSync(path.join(projectRoot(cwd), '.claude', CONFIG_NAME), 'utf8')));
  } catch { return mergeConfig(null); }
}

// State files are written to a temporary name and renamed, so a reader never sees half a file.
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* none */ }
    throw e;
  }
}

function dataDir() {
  const d = process.env.CLAUDE_PLUGIN_DATA || path.join(os.tmpdir(), 'token-saver-data');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function safeId(id) {
  return String(id || 'nosession').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function fileInfo(filePath, cwd) {
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(cwd || process.cwd(), filePath);
  let st;
  try { st = fs.statSync(abs); } catch { return null; }
  if (!st.isFile()) return null;
  const fd = fs.openSync(abs, 'r');
  try {
    const len = Math.min(st.size, MAX_TEXT);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    if (buf.subarray(0, Math.min(len, 4096)).includes(0)) return { size: st.size, text: null };
    return { size: st.size, text: buf.toString('utf8'), truncated: st.size > MAX_TEXT };
  } finally { fs.closeSync(fd); }
}

function relayFile(input) {
  const d = path.join(dataDir(), 'relay');
  fs.mkdirSync(d, { recursive: true });
  return path.join(d, `${safeId(input.session_id)}-${safeId(input.agent_id)}.json`);
}

function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    if (size > len) lines.shift();
    return lines;
  } finally { fs.closeSync(fd); }
}

// The record of the caller itself. A subagent's own record is never the main conversation's:
// when the hook input has no agent_transcript_path, Claude Code keeps it next to the main one, in
// <main record without .jsonl>/subagents/agent-<agent_id>.jsonl. If neither is there, nothing is read.
function ownTranscript(input) {
  if (!input.agent_id) return input.transcript_path || '';
  if (input.agent_transcript_path) return input.agent_transcript_path;
  const main = String(input.transcript_path || '');
  if (!main || !/^[\w.-]+$/.test(String(input.agent_id))) return '';
  const guess = main.replace(/\.jsonl$/i, '') + '/subagents/agent-' + input.agent_id + '.jsonl';
  try { return fs.statSync(guess).isFile() ? guess : ''; } catch { return ''; }
}

// returns advice text the first time a subagent run is over its cap
function relayPost(input) {
  if (!input.agent_id) return null;
  const file = relayFile(input);
  if (fs.existsSync(file)) return null;
  const tp = ownTranscript(input);
  if (!tp) return null;
  const tokens = contextTokensFromLines(readTail(tp, 64 * 1024), true);
  if (!overCap(tokens, loadConfig(input.cwd))) return null;
  try { fs.writeFileSync(file, JSON.stringify({ t: Date.now(), tokens }), { flag: 'wx' }); } catch { return null; }
  return relayAdvice(input.agent_id, input.session_id);
}

// model of the caller: last assistant row with message.model in the last 64 KB of its own transcript
function starterModel(input) {
  const tp = ownTranscript(input);
  if (!tp) return '';
  try {
    const lines = readTail(tp, 64 * 1024);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      let row; try { row = JSON.parse(lines[i]); } catch { continue; }
      if (row && row.type === 'assistant' && row.message && typeof row.message.model === 'string' && row.message.model) return row.message.model;
    }
  } catch { /* unknown */ }
  return '';
}

function preToolUse(input) {
  const tool = input.tool_name;
  const ti = input.tool_input || {};
  const cfg = loadConfig(input.cwd);
  if (tool === 'Read') {
    const fp = ti.file_path || ti.path;
    if (!fp) return null;
    // size is only needed when no range is given and the name is not blocked outright
    const needInfo = ti.offset == null && ti.limit == null && !ti.pages;
    const info = needInfo ? fileInfo(fp, input.cwd) : null;
    const d = decideRead(ti, cfg, info);
    return d ? denyOutput(d.deny) : null;
  }
  if (tool === 'Agent' || tool === 'Task') {
    const cf = path.join(dataDir(), 'starts', `${safeId(input.session_id)}-${safeId(input.agent_id)}.json`);
    const now = Date.now();
    let times = [];
    let recent = [];
    try { const st = JSON.parse(fs.readFileSync(cf, 'utf8')); times = recentStarts(st.times, now); recent = Array.isArray(st.recent) ? st.recent : []; } catch { /* none yet */ }
    const d = decideAgent(ti, ti.model ? starterModel(input) : '', !!input.agent_id, times.length, cfg, recent);
    if (d.deny) return denyOutput(d.deny);
    try {
      fs.mkdirSync(path.dirname(cf), { recursive: true });
      writeAtomic(cf, JSON.stringify({ times: [...times, now], recent: pushRecent(recent, startKey(ti)) }));
    } catch { /* counting must never block */ }
    return null;
  }
  if (tool === 'Bash' || tool === 'PowerShell') {
    const d = decideShell(tool, ti, cfg);
    return d ? rewriteOutput(d.updatedInput, d.approve) : null;
  }
  return null;
}

function failureFile(input) {
  return path.join(dataDir(), `fail-${safeId(input.session_id)}-${safeId(input.agent_id)}.json`);
}

function shellAdvice(input, failed) {
  if (input.tool_name !== 'Bash' && input.tool_name !== 'PowerShell') return null;
  const key = normalizeCommand(input.tool_input && input.tool_input.command);
  if (!key) return null;
  const file = failureFile(input);
  const { next, advice } = nextFailureState(readJson(file), key, failed);
  if (next) writeAtomic(file, JSON.stringify(next));
  else { try { fs.unlinkSync(file); } catch { /* none */ } }
  return advice;
}

function postTool(input, failed) {
  const parts = [];
  try { const a = shellAdvice(input, failed); if (a) parts.push(a); } catch { /* ignore */ }
  try { const a = relayPost(input); if (a) parts.push(a); } catch { /* ignore */ }
  return parts.length ? contextOutput(failed ? 'PostToolUseFailure' : 'PostToolUse', parts.join('\n')) : null;
}

function userPromptSubmit(input) {
  if (!input.transcript_path) return null;
  const cfg = loadConfig(input.cwd);
  const marker = path.join(dataDir(), `warned-${safeId(input.session_id)}`);
  if (fs.existsSync(marker)) return null;
  const lines = readTail(input.transcript_path, 1_000_000);
  const tokens = contextTokensFromLines(lines);
  const msg = decideHandoff(tokens, cfg, false, input.session_id);
  if (!msg) return null;
  writeAtomic(marker, String(Date.now()));
  return msg;
}

// Drop state files older than 7 days, in the data folder and its relay and starts folders.
function cleanState() {
  const d = dataDir();
  const now = Date.now();
  const old = (p) => now - fs.statSync(p).mtimeMs > STATE_MAX_AGE;
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f);
    try { if ((f.startsWith('fail-') || f.startsWith('warned-')) && old(p)) fs.unlinkSync(p); } catch { /* ignore */ }
  }
  for (const sub of ['relay', 'starts']) {
    let names = [];
    try { names = fs.readdirSync(path.join(d, sub)); } catch { continue; }
    for (const f of names) {
      const p = path.join(d, sub, f);
      try { if (f.endsWith('.json') && old(p)) fs.unlinkSync(p); } catch { /* ignore */ }
    }
  }
}

// After a compaction, the main conversation gets its own handoff note back (same session id).
function compactNote(input) {
  if (!input || input.source !== 'compact' || input.agent_id || !input.session_id) return null;
  try { return compactText(input.session_id, fs.readFileSync(path.join(projectRoot(input.cwd), handoffPath(input.session_id)), 'utf8')); } catch { return null; }
}

function sessionStart(input) {
  const note = compactNote(input);
  try { cleanState(); } catch { /* ignore */ }
  return note ? `${SESSION_START_TEXT}\n\n${note}` : SESSION_START_TEXT;
}

async function main() {
  const event = process.argv[2];
  const raw = await readStdin();
  let input = {};
  try { input = raw.trim() ? JSON.parse(raw) : {}; } catch { return done(); }
  if (!input || typeof input !== 'object') return done();
  switch (event) {
    case 'SessionStart': return done(sessionStart(input));
    case 'UserPromptSubmit': return done(userPromptSubmit(input));
    case 'PreToolUse': return done(preToolUse(input));
    case 'PostToolUse': return done(postTool(input, responseFailed(input.tool_response)));
    case 'PostToolUseFailure': return done(postTool(input, true));
    default: return done();
  }
}

try { await main(); } catch { process.exit(0); }
