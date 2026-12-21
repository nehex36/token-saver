// Run: node hooks/test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as R from './rules.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(here, 'hook.mjs');
const cfg = R.mergeConfig(null);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-test-'));

function runHook(event, stdin, extraEnv = {}) {
  const r = spawnSync(process.execPath, [HOOK, event], {
    input: stdin,
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_PLUGIN_DATA: path.join(tmp, 'data'), ...extraEnv },
  });
  return { code: r.status, out: r.stdout, err: r.stderr, json: (() => { try { return JSON.parse(r.stdout); } catch { return null; } })() };
}

// ---------- config ----------
test('config: defaults and overrides', () => {
  assert.equal(cfg.readMaxBytes, 32000);
  assert.equal(cfg.handoffTokens, 400000);
  const c = R.mergeConfig({ readMaxBytes: 100, allowExtensions: ['csv', '.TSV'], handoffTokens: 5, junk: 1 });
  assert.equal(c.readMaxBytes, 100);
  assert.deepEqual(c.allowExtensions, ['.csv', '.tsv']);
  assert.equal(c.handoffTokens, 5);
  assert.equal(R.mergeConfig({ readMaxBytes: -3 }).readMaxBytes, 32000);
});

// ---------- Read ----------
test('read: lock, minified and map files are refused', () => {
  for (const f of ['/a/package-lock.json', 'C:\\x\\yarn.lock', '/a/pnpm-lock.yaml', '/a/Cargo.lock', '/a/poetry.lock', '/a/Gemfile.lock', '/a/app.min.js', '/a/app.min.css', '/a/app.js.map']) {
    const d = R.decideRead({ file_path: f }, cfg, null);
    assert.ok(d && d.deny, `should refuse ${f}`);
  }
  assert.equal(R.decideRead({ file_path: '/a/app.js' }, cfg, { size: 10, text: 'x' }), null);
});

test('read: refused even with a range', () => {
  assert.ok(R.decideRead({ file_path: '/a/yarn.lock', offset: 1, limit: 10 }, cfg, null).deny);
});

test('read: allowExtensions lifts the name rule', () => {
  const c = R.mergeConfig({ allowExtensions: ['.map'] });
  assert.equal(R.decideRead({ file_path: '/a/x.js.map' }, c, { size: 10, text: '' }), null);
});

test('read: large file without range is refused with an outline of at most 40 lines', () => {
  let text = '';
  for (let i = 0; i < 100; i++) text += `export function f${i}() {\n  return ${i};\n}\n`;
  text += 'const pad = "' + 'x'.repeat(40000) + '";\n';
  const d = R.decideRead({ file_path: '/a/big.js' }, cfg, { size: text.length, text });
  assert.ok(d && d.deny);
  assert.match(d.deny, /offset and limit/);
  const rows = d.deny.split('\n').filter((l) => /^\d+: /.test(l));
  assert.ok(rows.length > 0 && rows.length <= 40, `outline rows ${rows.length}`);
  assert.match(rows[0], /^1: export function f0/);
});

test('read: a range, a small file, a binary, or an allowed extension passes', () => {
  const big = { size: 90000, text: 'a\n'.repeat(1000) };
  assert.equal(R.decideRead({ file_path: '/a/big.txt', offset: 10 }, cfg, big), null);
  assert.equal(R.decideRead({ file_path: '/a/big.txt', limit: 50 }, cfg, big), null);
  assert.equal(R.decideRead({ file_path: '/a/small.txt' }, cfg, { size: 100, text: 'hi' }), null);
  assert.equal(R.decideRead({ file_path: '/a/pic.png' }, cfg, big), null);
  assert.equal(R.decideRead({ file_path: '/a/x.bin' }, cfg, { size: 90000, text: null }), null);
  const c = R.mergeConfig({ allowExtensions: ['.csv'] });
  assert.equal(R.decideRead({ file_path: '/a/d.csv' }, c, big), null);
});

test('read: markdown outline uses headings; threshold comes from config', () => {
  const md = '# Title\ntext\n## Part\nmore\n'.repeat(3);
  const c = R.mergeConfig({ readMaxBytes: 10 });
  const d = R.decideRead({ file_path: '/a/doc.md' }, c, { size: md.length, text: md });
  assert.match(d.deny, /^1: # Title/m);
});

test('read: real files through the hook program', () => {
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
  const big = path.join(proj, 'big.py');
  fs.writeFileSync(big, 'def a():\n    pass\n'.repeat(3000));
  const small = path.join(proj, 'small.py');
  fs.writeFileSync(small, 'def a():\n    pass\n');
  const ev = (file, extra = {}) => JSON.stringify({ cwd: proj, tool_name: 'Read', tool_input: { file_path: file, ...extra } });
  let r = runHook('PreToolUse', ev(big));
  assert.equal(r.code, 0);
  assert.equal(r.json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /def a\(\)/);
  assert.equal(runHook('PreToolUse', ev(big, { limit: 20 })).out, '');
  assert.equal(runHook('PreToolUse', ev(small)).out, '');
  assert.equal(runHook('PreToolUse', ev(path.join(proj, 'missing.py'))).out, '');
  fs.writeFileSync(path.join(proj, '.claude', 'token-saver.json'), JSON.stringify({ readMaxBytes: 10, allowExtensions: ['.py'] }));
  assert.equal(runHook('PreToolUse', ev(big)).out, '', 'allowExtensions honoured');
  fs.writeFileSync(path.join(proj, '.claude', 'token-saver.json'), JSON.stringify({ readMaxBytes: 10 }));
  assert.equal(runHook('PreToolUse', ev(small)).json.hookSpecificOutput.permissionDecision, 'deny', 'readMaxBytes honoured');
});

// ---------- noisy commands ----------
test('shell: known noisy commands are classified', () => {
  for (const c of ['pytest', 'pytest -x tests/', 'python -m pytest', 'jest', 'npx jest --ci', 'vitest run', 'npm test', 'npm run test', 'cargo test', 'go test ./...', 'npm install', 'npm i left-pad', 'pip install requests', 'python3 -m pip install -r r.txt']) {
    assert.equal(R.classifyNoisy(c), 'tail', c);
  }
  assert.equal(R.classifyNoisy('git log'), 'head');
  assert.equal(R.classifyNoisy('git log --oneline'), 'head');
});

test('shell: bounded, filtered or other commands are left alone', () => {
  for (const c of [
    'git log -n 5', 'git log -20', 'git log --max-count=3', 'git status', 'ls -la', 'echo hi',
    'pytest | tail -20', 'npm test > out.txt', 'npm test 2>&1', 'npm test | grep fail', 'cargo test && echo ok',
    'pytest; echo done', 'npm test &', 'pytest -k "a|b"', 'npm test -- --watch', 'echo $(npm test)', 'npm run build', 'npm run test:unit',
  ]) {
    assert.equal(R.classifyNoisy(c), null, c);
  }
  assert.equal(R.decideShell('Bash', { command: 'pytest | tail' }, cfg), null);
});

test('shell: Bash rewrite via the hook uses updatedInput and keeps other fields', () => {
  const r = runHook('PreToolUse', JSON.stringify({ cwd: tmp, tool_name: 'Bash', tool_input: { command: 'npm test', description: 'run tests', timeout: 1000 } }));
  const o = r.json.hookSpecificOutput;
  assert.equal(o.hookEventName, 'PreToolUse');
  assert.equal(o.updatedInput.description, 'run tests');
  assert.equal(o.updatedInput.timeout, 1000);
  assert.match(o.updatedInput.command, /npm test >"\$__ts_log" 2>&1/);
  assert.equal(o.permissionDecision, undefined, 'does not auto-approve by default');
  fs.mkdirSync(path.join(tmp, 'p2', '.claude'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'p2', '.claude', 'token-saver.json'), '{"rewriteAutoApprove":true}');
  const r2 = runHook('PreToolUse', JSON.stringify({ cwd: path.join(tmp, 'p2'), tool_name: 'Bash', tool_input: { command: 'npm test' } }));
  assert.equal(r2.json.hookSpecificOutput.permissionDecision, 'allow');
  assert.match(r2.json.hookSpecificOutput.updatedInput.command, /__ts_log/);
});

function findBash() {
  for (const b of ['bash', 'sh']) {
    const r = spawnSync(b, ['-c', 'echo ok'], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim() === 'ok') return b;
  }
  return null;
}

test('shell: rewritten Bash command keeps the exit code and returns only the last 40 lines', { skip: !findBash() && 'no bash' }, () => {
  const bash = findBash();
  const inner = `${JSON.stringify(process.execPath).replace(/\\/g, '/')} -e "for(let i=1;i<=100;i++)console.log('line'+i);process.exit(3)"`;
  const wrapped = R.wrapBash(inner);
  const r = spawnSync(bash, ['-c', wrapped], { encoding: 'utf8' });
  assert.equal(r.status, 3, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines[0], 'line61');
  assert.equal(lines[39], 'line100');
  assert.match(lines[40], /exit code 3; full log: .+/);
  assert.equal(lines.length, 41);
  const logPath = /full log: (.+)$/.exec(lines[40])[1];
  const cat = spawnSync(bash, ['-c', 'cat "' + logPath + '"'], { encoding: 'utf8' });
  assert.ok(cat.stdout.startsWith('line1\nline2\n') && cat.stdout.includes('line100'), 'full output is in the log');
  const ok = spawnSync(bash, ['-c', R.wrapBash(`${JSON.stringify(process.execPath).replace(/\\/g, '/')} -e "console.log('fine')"`)], { encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /fine\n\[token-saver\] exit code 0/);
});

test('shell: head mode keeps the first 40 lines', { skip: !findBash() && 'no bash' }, () => {
  const bash = findBash();
  const inner = `${JSON.stringify(process.execPath).replace(/\\/g, '/')} -e "for(let i=1;i<=100;i++)console.log('line'+i)"`;
  const r = spawnSync(bash, ['-c', R.wrapBash(inner, 'head')], { encoding: 'utf8' });
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines[0], 'line1');
  assert.equal(lines[39], 'line40');
});

function findPowerShell() {
  for (const b of ['powershell', 'pwsh']) {
    const r = spawnSync(b, ['-NoProfile', '-Command', 'Write-Output ok'], { encoding: 'utf8' });
    if (!r.error && r.status === 0 && r.stdout.trim() === 'ok') return b;
  }
  return null;
}

test('shell: rewritten PowerShell command keeps the exit code', { skip: !findPowerShell() && 'no PowerShell' }, () => {
  const ps = findPowerShell();
  const node = process.execPath.replace(/\\/g, '/');
  const inner = `& '${node}' -e "for(let i=1;i<=100;i++)console.log('line'+i);process.exit(3)"`;
  // the rewrite is only applied to known noisy commands, so wrap directly
  const wrapped = R.wrapPowerShell(inner);
  const r = spawnSync(ps, ['-NoProfile', '-Command', wrapped], { encoding: 'utf8' });
  assert.equal(r.status, 3, r.stderr + r.stdout);
  const lines = r.stdout.trim().split(/\r?\n/);
  assert.equal(lines[0], 'line61');
  assert.match(lines[lines.length - 1], /exit code 3; full log:/);
});

test('shell: PowerShell rewrite is produced for PowerShell and left alone with a pipe', () => {
  const d = R.decideShell('PowerShell', { command: 'pytest -x' }, cfg);
  assert.match(d.updatedInput.command, /^\$tsLog = /);
  assert.match(d.updatedInput.command, /exit \$tsRc$/);
  assert.equal(R.decideShell('PowerShell', { command: 'pytest | Select-Object -Last 5' }, cfg), null);
});

// ---------- two-attempt stop ----------
test('failures: second consecutive failure of the same command gives the stop instruction', () => {
  let s = R.nextFailureState(null, 'npm test', true);
  assert.equal(s.advice, null);
  s = R.nextFailureState(s.next, 'npm test', true);
  assert.match(s.advice, /three hypotheses/);
  assert.match(s.advice, /read-only/);
  const other = R.nextFailureState(s.next, 'ls', true);
  assert.equal(other.advice, null);
  assert.equal(other.next.count, 1);
  const ok = R.nextFailureState({ key: 'npm test', count: 1 }, 'npm test', false);
  assert.equal(ok.next, null);
  const ok2 = R.nextFailureState({ key: 'npm test', count: 1 }, 'ls', false);
  assert.equal(ok2.next.key, 'npm test');
});

test('failures: a rewritten command is keyed by the original', () => {
  const w = R.wrapBash('npm test');
  assert.equal(R.normalizeCommand(w), 'npm test');
  assert.equal(R.normalizeCommand(R.wrapPowerShell('npm   test')), 'npm test');
});

test('failures: counted per session through the hook program', () => {
  const env = { CLAUDE_PLUGIN_DATA: path.join(tmp, 'data-f') };
  const fail = (sid, cmd) => runHook('PostToolUseFailure', JSON.stringify({ session_id: sid, tool_name: 'Bash', tool_input: { command: cmd }, error: 'Exit code 1' }), env);
  assert.equal(fail('s1', 'make build').out, '');
  const second = fail('s1', 'make build');
  assert.equal(second.json.hookSpecificOutput.hookEventName, 'PostToolUseFailure');
  assert.match(second.json.hookSpecificOutput.additionalContext, /Stop editing/);
  assert.equal(fail('s2', 'make build').out, '', 'other session starts at one');
  // success of the same command resets the streak
  runHook('PostToolUse', JSON.stringify({ session_id: 's1', tool_name: 'Bash', tool_input: { command: 'make build' }, tool_response: { stdout: 'ok' } }), env);
  assert.equal(fail('s1', 'make build').out, '');
});

// ---------- handoff ----------
function transcript(rows) {
  const f = path.join(tmp, `t-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return f;
}
const asst = (n, extra = {}) => ({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 10, cache_creation_input_tokens: 90, cache_read_input_tokens: n } }, ...extra });

test('handoff: token count comes from the last main-thread assistant row', () => {
  const lines = [asst(1000), asst(500000, { isSidechain: true }), { type: 'user', message: { content: 'x' } }].map((r) => JSON.stringify(r));
  assert.equal(R.contextTokensFromLines(lines), 1100);
  assert.equal(R.contextTokensFromLines(['not json', '{}']), null);
});

test('handoff: said once per session when over the threshold', () => {
  const env = { CLAUDE_PLUGIN_DATA: path.join(tmp, 'data-h') };
  const big = transcript([asst(10), asst(450000)]);
  const small = transcript([asst(10), asst(1000)]);
  const mk = (sid, t) => JSON.stringify({ session_id: sid, transcript_path: t, cwd: tmp, prompt: 'go' });
  assert.equal(runHook('UserPromptSubmit', mk('h0', small), env).out, '');
  const first = runHook('UserPromptSubmit', mk('h1', big), env);
  assert.match(first.out, /\.claude\/scratch\/handoffs\/h1\.md/, 'its own file');
  assert.doesNotMatch(first.out, /HANDOFF\.md/, 'never the shared file');
  assert.match(first.out, /Do not stop or pause partway/);
  assert.match(first.out, /fully done/);
  assert.doesNotMatch(first.out, /clear_session|\/clear/, 'never clears itself');
  assert.match(first.out, /start_session.*detach_session.*replaced by/s, 'desktop: new session at top level, old one points to it');
  assert.match(first.out, /start_session[^)]*"Name 2", then "Name 3"/, 'desktop: the new session gets the old title plus the next number');
  assert.doesNotMatch(first.out, /archive_session|parentSessionId/, 'no archiving, no parent messaging');
  assert.match(first.out, /In a terminal, ask the user to start a fresh conversation/, 'terminal: asks the user');
  assert.match(first.out, /15 lines/);
  assert.equal(runHook('UserPromptSubmit', mk('h1', big), env).out, '', 'only once');
  assert.match(runHook('UserPromptSubmit', mk('h2', big), env).out, /handoffs\/h2\.md/, 'new session warned again, with its own file');
});

test('handoff: threshold comes from the project config', () => {
  const env = { CLAUDE_PLUGIN_DATA: path.join(tmp, 'data-h2') };
  const proj = path.join(tmp, 'p3');
  fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.claude', 'token-saver.json'), '{"handoffTokens": 500}');
  const t = transcript([asst(1000)]);
  assert.match(runHook('UserPromptSubmit', JSON.stringify({ session_id: 'c1', transcript_path: t, cwd: proj }), env).out, /handoffs\/c1\.md/);
});

// ---------- SessionStart ----------
test('session start: at most 90 words, general rules only', () => {
  const r = runHook('SessionStart', JSON.stringify({ session_id: 'x', cwd: tmp }));
  assert.equal(r.code, 0);
  const words = r.out.trim().split(/\s+/).length;
  assert.ok(words <= 90, `${words} words`);
  assert.match(r.out, /RELAY/);
  assert.match(r.out, /token-saver:diagnose/);
  assert.match(r.out, /never above yours, never fable/);
  assert.doesNotMatch(r.out, /work-governance|scout|auditor|researcher|company/i);
});

test('session start after a compaction gives the main conversation its own note back', () => {
  const proj = path.join(tmp, 'pc');
  fs.mkdirSync(path.join(proj, '.claude', 'scratch', 'handoffs'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.git'), '');
  fs.writeFileSync(path.join(proj, '.claude', 'scratch', 'handoffs', 'c1.md'), 'Goal: finish the report.');
  const mk = (o) => JSON.stringify({ cwd: proj, ...o });
  const r = runHook('SessionStart', mk({ session_id: 'c1', source: 'compact' }));
  assert.match(r.out, /compacted/);
  assert.match(r.out, /Goal: finish the report\./);
  assert.doesNotMatch(runHook('SessionStart', mk({ session_id: 'c1', source: 'startup' })).out, /finish the report/, 'only after a compaction');
  assert.doesNotMatch(runHook('SessionStart', mk({ session_id: 'c2', source: 'compact' })).out, /finish the report/, 'never another conversation\'s note');
  assert.doesNotMatch(runHook('SessionStart', mk({ session_id: 'c1', source: 'compact', agent_id: 'a1' })).out, /finish the report/, 'not for a subagent');
});

// ---------- robustness ----------
test('every event exits 0 silently on malformed or empty stdin', () => {
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Nonsense']) {
    for (const bad of ['{not json', '', '   ', 'null', '[1,2]', '"str"']) {
      const r = runHook(ev, bad);
      assert.equal(r.code, 0, `${ev} / ${JSON.stringify(bad)}`);
      if (ev !== 'SessionStart') assert.equal(r.out, '', `${ev} / ${JSON.stringify(bad)}`);
    }
  }
});

test('exits 0 silently on odd but valid input', () => {
  const odd = [
    { tool_name: 'Read' },
    { tool_name: 'Read', tool_input: { file_path: 5 } },
    { tool_name: 'Bash', tool_input: { command: 42 } },
    { tool_name: 'Bash', tool_input: null },
    { transcript_path: path.join(tmp, 'does-not-exist.jsonl') },
    { tool_name: 'Read', tool_input: { file_path: tmp } },
  ];
  for (const ev of ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure']) {
    for (const o of odd) {
      const r = runHook(ev, JSON.stringify(o));
      assert.equal(r.code, 0, `${ev} ${JSON.stringify(o)}`);
      assert.equal(r.out, '');
    }
  }
});

test('exits 0 silently when the data folder cannot be created', () => {
  const blocker = path.join(tmp, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const r = runHook('PostToolUseFailure', JSON.stringify({ session_id: 'z', tool_name: 'Bash', tool_input: { command: 'x' } }), { CLAUDE_PLUGIN_DATA: path.join(blocker, 'sub') });
  assert.equal(r.code, 0);
  assert.equal(r.out, '');
});


// ---------- subagent relay ----------
test('relay: a subagent is measured by its own record, never by the main conversation', () => {
  const env = { CLAUDE_PLUGIN_DATA: path.join(tmp, 'data-own') };
  const bigMain = transcript([asst(1000), asst(300000)]);
  const post = (id) => runHook('PostToolUse', JSON.stringify({ session_id: 'own1', agent_id: id, transcript_path: bigMain, cwd: tmp, tool_name: 'Read', tool_input: {}, tool_response: 'x' }), env);
  // no agent_transcript_path and no record of its own on disk: the main conversation's size must not count
  assert.equal(post('agA').out, '', 'a huge main conversation does not cap a fresh subagent');
  // its own record, where Claude Code keeps it, is found and counted
  const dir = path.join(bigMain.replace(/\.jsonl$/i, ''), 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(transcript([asst(1000), asst(2000)]), path.join(dir, 'agent-agB.jsonl'));
  assert.equal(post('agB').out, '', 'a small own record: under the cap');
  fs.copyFileSync(transcript([asst(1000), asst(120000)]), path.join(dir, 'agent-agC.jsonl'));
  assert.match(post('agC').json.hookSpecificOutput.additionalContext, /RELAY/, 'a large own record: over the cap');
});

test('handoff: one file per conversation and per subagent, never shared', () => {
  const a = R.handoffPath('s1'), b = R.handoffPath('s2'), s = R.handoffPath('s1', 'ag1'), t = R.handoffPath('s1', 'ag2');
  assert.equal(a, '.claude/scratch/handoffs/s1.md');
  assert.equal(s, '.claude/scratch/handoffs/s1-ag1.md');
  assert.equal(new Set([a, b, s, t]).size, 4);
  assert.equal(R.handoffPath('../x/y'), '.claude/scratch/handoffs/.._x_y.md', 'no path tricks');
});

test('relay: cap, one instruction to finish first, never a refused tool; main never capped', () => {
  const env = { CLAUDE_PLUGIN_DATA: path.join(tmp, 'data-r') };
  const small = transcript([asst(1000)]);
  const big = transcript([asst(1000), asst(120000)]);
  const post = (t, extra = {}) => runHook('PostToolUse', JSON.stringify({ session_id: 'r1', agent_id: 'ag1', agent_transcript_path: t, transcript_path: small, cwd: tmp, tool_name: 'Read', tool_input: {}, tool_response: 'x', ...extra }), env);
  const pre = (tool, ti, extra = {}) => runHook('PreToolUse', JSON.stringify({ session_id: 'r1', agent_id: 'ag1', cwd: tmp, tool_name: tool, tool_input: ti, ...extra }), env);
  assert.equal(post(small).out, '', 'under the cap nothing');
  assert.equal(fs.existsSync(path.join(tmp, 'data-r', 'relay', 'r1-ag1.json')), false);
  const first = post(big);
  assert.match(first.json.hookSpecificOutput.additionalContext, /Do not stop partway.*handoffs\/r1-ag1\.md.*RELAY/s);
  assert.ok(fs.existsSync(path.join(tmp, 'data-r', 'relay', 'r1-ag1.json')), 'flag written');
  assert.equal(post(big).out, '', 'instruction only once');
  assert.equal(pre('Write', { file_path: '/p/.claude/scratch/handoffs/r1-ag1.md' }).out, '', 'handoff write allowed');
  for (let i = 1; i <= 20; i++) assert.equal(pre('Grep', { pattern: 'x' }).out, '', 'past the cap, call ' + i + ' still runs');
  assert.equal(pre('Read', { file_path: '/p/a.js', offset: 1, limit: 5 }).out, '', 'reads still run');
  // other agent and main conversation are untouched
  assert.equal(pre('Grep', {}, { agent_id: 'ag2' }).out, '');
  const main = runHook('PostToolUse', JSON.stringify({ session_id: 'r1', transcript_path: big, cwd: tmp, tool_name: 'Read', tool_input: {} }), env);
  assert.equal(main.out, '');
  const mainPre = runHook('PreToolUse', JSON.stringify({ session_id: 'r1', cwd: tmp, tool_name: 'Grep', tool_input: {} }), env);
  assert.equal(mainPre.out, '');
});

test('relay: subagentCapTokens config honoured, measured on the subagent\'s own record', () => {
  const env = { CLAUDE_PLUGIN_DATA: path.join(tmp, 'data-r2') };
  const proj = path.join(tmp, 'p4');
  fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.claude', 'token-saver.json'), '{"subagentCapTokens": 5000}');
  const t = transcript([asst(10000, { isSidechain: true })]);
  const r = runHook('PostToolUse', JSON.stringify({ session_id: 'r2', agent_id: 'a9', agent_transcript_path: t, transcript_path: t, cwd: proj, tool_name: 'Read', tool_input: {} }), env);
  assert.match(r.out, /RELAY/);
  const other = runHook('PostToolUse', JSON.stringify({ session_id: 'r3', agent_id: 'a9', agent_transcript_path: t, transcript_path: t, cwd: tmp, tool_name: 'Read', tool_input: {} }), env);
  assert.equal(other.out, '', 'default cap is 100000');
});

test('agent: effort and start caps', () => {
  const run = (env, session, ti, extra = {}, cwd = tmp) => {
    const r = runHook('PreToolUse', JSON.stringify({ session_id: session, cwd, tool_name: 'Agent', tool_input: ti, ...extra }), env);
    return r.json ? r.json.hookSpecificOutput : null;
  };
  const env = { CLAUDE_PLUGIN_DATA: path.join(tmp, 'data-c') };
  assert.match(run(env, 'e1', { effort: 'max' }).permissionDecisionReason, /effort "max" is not allowed/);
  assert.match(run(env, 'e1', { effort: 'xhigh' }).permissionDecisionReason, /effort "xhigh" is not allowed/);
  assert.equal(run(env, 'e1', { effort: 'high' }), null);
  for (let i = 0; i < 38; i++) assert.equal(run(env, 'e1', {}), null);
  assert.equal(run(env, 'e1', {}), null, '40th allowed');
  const d = run(env, 'e1', {});
  assert.match(d.permissionDecisionReason, /started 40 subagents.*safety ceiling.*maxStartsMain/s);
  assert.equal(run(env, 'e2', {}), null, 'other session');
  for (let i = 0; i < 10; i++) assert.equal(run(env, 'e2', {}, { agent_id: 'a' }), null);
  assert.match(run(env, 'e2', {}, { agent_id: 'a' }).permissionDecisionReason, /maxStartsSubagent/);
  assert.equal(run(env, 'e2', {}, { agent_id: 'b' }), null, 'other run');
  const proj = path.join(tmp, 'proj-caps');
  fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.claude', 'token-saver.json'), JSON.stringify({ maxStartsMain: 1 }));
  assert.equal(run(env, 'e3', {}, {}, proj), null);
  assert.match(run(env, 'e3', {}, {}, proj).permissionDecisionReason, /started 1 subagents.*maxStartsMain/s, 'config override');
  assert.equal(R.mergeConfig(null).maxStartsMain, 40);
  assert.equal(R.mergeConfig(null).maxStartsSubagent, 10);
});

test('agent: loop detector refuses the 3rd identical start', () => {
  const env = { CLAUDE_PLUGIN_DATA: path.join(tmp, 'data-loop') };
  const run = (session, ti, cwd = tmp) => {
    const r = runHook('PreToolUse', JSON.stringify({ session_id: session, cwd, tool_name: 'Agent', tool_input: ti }), env);
    return r.json ? r.json.hookSpecificOutput : null;
  };
  const ti = { subagent_type: 'x', prompt: 'Check the lease' };
  assert.equal(run('L1', ti), null);
  assert.equal(run('L1', ti), null);
  assert.match(run('L1', ti).permissionDecisionReason, /already started this agent with the same task twice/);
  assert.equal(run('L1', { ...ti, prompt: 'Check the lease terms' }), null, 'different prompt');
  const st = JSON.parse(fs.readFileSync(path.join(tmp, 'data-loop', 'starts', 'L1-nosession.json'), 'utf8'));
  assert.equal(st.times.length, 3, 'refused start not recorded');
  assert.match(st.recent[0].hash, /^[0-9a-f]{12}$/);
  assert.equal(st.recent[0].callee, 'x');
  // digits, case and spacing do not matter
  assert.equal(run('L2', { prompt: 'Retry attempt 2 of the  review' }), null);
  assert.equal(run('L2', { prompt: 'retry ATTEMPT 3 of the review' }), null);
  assert.match(run('L2', { prompt: 'Retry attempt 14 of the review' }).permissionDecisionReason, /same task twice/);
  // another callee, same prompt
  assert.equal(run('L1', { subagent_type: 'y', prompt: 'Check the lease' }), null);
  assert.equal(run('L1', { prompt: 'Check the lease' }), null, 'general callee');
  // switched off
  const proj = path.join(tmp, 'proj-loop');
  fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.claude', 'token-saver.json'), JSON.stringify({ loopDetector: false }));
  for (let i = 0; i < 4; i++) assert.equal(run('L3', ti, proj), null);
});

// ---------- files ----------
test('hooks.json and plugin.json parse and use the expected shape', () => {
  const root = path.join(here, '..');
  const hooks = JSON.parse(fs.readFileSync(path.join(here, 'hooks.json'), 'utf8'));
  assert.ok(hooks.hooks);
  for (const [ev, groups] of Object.entries(hooks.hooks)) {
    for (const g of groups) for (const h of g.hooks) {
      assert.equal(h.command, 'node');
      assert.equal(h.args[0], '${CLAUDE_PLUGIN_ROOT}/hooks/hook.mjs');
      assert.equal(h.args[1], ev);
    }
  }
  const m = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(m.name, 'token-saver');
});

// ---------- review fixes ----------
test('rewrite: shell metacharacters are never rewritten nor approved (Bash and PowerShell)', () => {
  const on = R.mergeConfig({ rewriteAutoApprove: true });
  for (const c of [
    'npm install (Remove-Item -Recurse -Force C:\\important)', 'npm install $(whoami)', 'npm install ${x}', 'npm install a; rm -rf x',
    'npm install a && b', 'npm install a | b', 'npm install a > f', 'npm install < f', 'npm install `id`', 'npm install @scope/pkg',
    'npm install a\nrm -rf x', 'npm install a\rb', 'npm install {a,b}', 'npm install $env:X', 'npm install @args',
  ]) {
    assert.equal(R.classifyNoisy(c), null, c);
    for (const tool of ['Bash', 'PowerShell']) assert.equal(R.decideShell(tool, { command: c }, on), null, tool + ' ' + c);
  }
  const r = runHook('PreToolUse', JSON.stringify({ cwd: tmp, tool_name: 'PowerShell', tool_input: { command: 'npm install (Remove-Item -Recurse -Force C:\\important)' } }));
  assert.equal(r.out, '');
});

test('rewrite: auto-approval only for plain flags and words; others rewritten without a decision', () => {
  const on = R.mergeConfig({ rewriteAutoApprove: true });
  const off = R.mergeConfig(null);
  for (const c of ['npm test', 'npm t', 'npm run test', 'pytest -x -q', 'python -m pytest -q', 'cargo test --release', 'go test']) {
    assert.equal(R.decideShell('Bash', { command: c }, on).approve, true, c);
    assert.equal(R.decideShell('Bash', { command: c }, off).approve, false, c + ' (option off)');
  }
  // an install is rewritten but never approved by the plugin: it goes through the normal permission flow
  for (const c of ['npm install', 'npm i left-pad', 'npm ci --ignore-scripts', 'pnpm install', 'pip install requests --upgrade', 'python -m pip install requests']) {
    const d = R.decideShell('Bash', { command: c }, on);
    assert.ok(d, 'still rewritten: ' + c);
    assert.equal(d.approve, false, 'an install is not approved: ' + c);
    assert.equal(R.isApprovable(c), false, c);
  }
  for (const c of [
    'npm i https://example.com/pkg.tgz', 'npm i github:user/repo', 'npm i user/repo', 'npm i ./local', 'npm i ..', 'npm i .', 'npm i pkg.tgz', 'npm i C:\\x\\y',
    'npm i file:../x', 'npm i npm:other', 'pip install -r r.txt', 'pip install -e .', 'pip install --index-url=https://evil/ x', 'npm i --registry https://evil x',
    'go test ./...', 'pytest tests/', 'pytest -k "a b"', "npm i 'x'",
  ]) {
    const d = R.decideShell('Bash', { command: c }, on);
    assert.ok(d, 'still rewritten: ' + c);
    assert.equal(d.approve, false, 'not approved: ' + c);
  }
  const r = runHook('PreToolUse', JSON.stringify({ cwd: tmp, tool_name: 'Bash', tool_input: { command: 'npm i https://example.com/pkg.tgz' } }), { CLAUDE_PROJECT_DIR: path.join(tmp, 'p2') });
  assert.ok(r.json.hookSpecificOutput.updatedInput, 'rewritten');
  assert.equal(r.json.hookSpecificOutput.permissionDecision, undefined, 'no decision, normal permission flow');
  const r2 = runHook('PreToolUse', JSON.stringify({ cwd: tmp, tool_name: 'Bash', tool_input: { command: 'npm i left-pad' } }), { CLAUDE_PROJECT_DIR: path.join(tmp, 'p2') });
  assert.ok(r2.json.hookSpecificOutput.updatedInput, 'an install is still rewritten');
  assert.equal(r2.json.hookSpecificOutput.permissionDecision, undefined, 'an install gets no decision from the plugin');
  const r3 = runHook('PreToolUse', JSON.stringify({ cwd: tmp, tool_name: 'Bash', tool_input: { command: 'npm test' } }), { CLAUDE_PROJECT_DIR: path.join(tmp, 'p2') });
  assert.equal(r3.json.hookSpecificOutput.permissionDecision, 'allow');
});

test('config: project root found from a sub-folder; .git marks a root; CLAUDE_PROJECT_DIR wins', () => {
  const proj = fs.mkdtempSync(path.join(tmp, 'root-'));
  fs.mkdirSync(path.join(proj, '.claude'));
  fs.mkdirSync(path.join(proj, 'a', 'b'), { recursive: true });
  const big = path.join(proj, 'a', 'b', 'big.txt');
  fs.writeFileSync(big, 'x'.repeat(100000));
  const ev = (cwd) => JSON.stringify({ cwd, tool_name: 'Read', tool_input: { file_path: big } });
  fs.writeFileSync(path.join(proj, '.claude', 'token-saver.json'), JSON.stringify({ readMaxBytes: 10 }));
  assert.equal(runHook('PreToolUse', ev(path.join(proj, 'a', 'b'))).json.hookSpecificOutput.permissionDecision, 'deny');
  fs.writeFileSync(path.join(proj, '.claude', 'token-saver.json'), JSON.stringify({ allowExtensions: ['.txt'] }));
  assert.equal(runHook('PreToolUse', ev(path.join(proj, 'a', 'b'))).out, '', 'config read from the root, not cwd');
  // .git marks a root too
  const g = fs.mkdtempSync(path.join(tmp, 'git-'));
  fs.mkdirSync(path.join(g, '.git')); fs.mkdirSync(path.join(g, '.claude')); fs.mkdirSync(path.join(g, 'sub'));
  fs.writeFileSync(path.join(g, '.claude', 'token-saver.json'), JSON.stringify({ allowExtensions: ['.txt'] }));
  assert.equal(runHook('PreToolUse', JSON.stringify({ cwd: path.join(g, 'sub'), tool_name: 'Read', tool_input: { file_path: big } })).out, '');
  // CLAUDE_PROJECT_DIR wins over cwd
  const other = fs.mkdtempSync(path.join(tmp, 'other-'));
  assert.equal(runHook('PreToolUse', ev(other), { CLAUDE_PROJECT_DIR: g }).out, '');
  assert.notEqual(runHook('PreToolUse', ev(other), { CLAUDE_PROJECT_DIR: other }).out, '');
});

test('failures: one agent success does not reset another agent count', () => {
  const env = { CLAUDE_PLUGIN_DATA: path.join(tmp, 'data-f2') };
  const ev = (name, agent, cmd, extra = {}) => runHook(name, JSON.stringify({ session_id: 's', agent_id: agent, tool_name: 'Bash', tool_input: { command: cmd }, ...extra }), env);
  assert.equal(ev('PostToolUseFailure', 'a1', 'make x').out, '');
  ev('PostToolUse', 'a2', 'make x', { tool_response: { stdout: 'ok' } });
  const second = ev('PostToolUseFailure', 'a1', 'make x');
  assert.match(second.json.hookSpecificOutput.additionalContext, /Stop editing/, 'a2 success did not reset a1');
  assert.equal(ev('PostToolUseFailure', 'a2', 'make x').out, '', 'a2 has its own count');
  const files = fs.readdirSync(path.join(tmp, 'data-f2')).filter((f) => f.startsWith('fail-'));
  assert.ok(files.includes('fail-s-a1.json') && files.includes('fail-s-a2.json'), files.join());
});

test('starts: only the last 10 minutes count; state is written by rename', () => {
  const env = { CLAUDE_PLUGIN_DATA: path.join(tmp, 'data-w') };
  const run = (session) => {
    const r = runHook('PreToolUse', JSON.stringify({ session_id: session, cwd: tmp, tool_name: 'Agent', tool_input: {} }), env);
    return r.json ? r.json.hookSpecificOutput : null;
  };
  const stateFile = (session) => path.join(tmp, 'data-w', 'starts', session + '-nosession.json');
  fs.mkdirSync(path.join(tmp, 'data-w', 'starts'), { recursive: true });
  const old = Date.now() - 11 * 60 * 1000;
  fs.writeFileSync(stateFile('w1'), JSON.stringify({ times: Array(40).fill(old), recent: [] }));
  assert.equal(run('w1'), null, '40 starts older than 10 minutes do not count');
  assert.equal(JSON.parse(fs.readFileSync(stateFile('w1'), 'utf8')).times.length, 1, 'old starts dropped');
  const fresh = Date.now() - 60 * 1000;
  fs.writeFileSync(stateFile('w2'), JSON.stringify({ times: Array(40).fill(fresh), recent: [] }));
  assert.match(run('w2').permissionDecisionReason, /started 40 subagents/);
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'data-w', 'starts')).filter((f) => f.endsWith('.tmp')), [], 'no temp files left');
  assert.equal(R.recentStarts([old, fresh, 'x', null], Date.now()).length, 1);
});

// ---------- subagent model ----------
test('agent: fable and mythos denied; opus, sonnet and no model allowed; no start log is written', () => {
  const env = { CLAUDE_PLUGIN_DATA: path.join(tmp, 'data-a') };
  const start = (tool, ti) => runHook('PreToolUse', JSON.stringify({ session_id: 'sa', cwd: tmp, tool_name: tool, tool_input: ti }), env);
  for (const tool of ['Agent', 'Task']) {
    const d = start(tool, { subagent_type: 'x', prompt: 'p', model: 'fable' });
    assert.equal(d.json.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(d.json.hookSpecificOutput.permissionDecisionReason, /opus.*sonnet/s);
    assert.equal(d.json.hookSpecificOutput.permissionDecisionReason.split('\n').length, 2);
  }
  assert.equal(start('Agent', { model: 'claude-fable-5' }).json.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(start('Agent', { model: 'claude-mythos-1' }).json.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(start('Agent', { subagent_type: 'reviewer', model: 'opus' }).out, '');
  assert.equal(start('Agent', { subagent_type: 'general-purpose', model: 'sonnet' }).out, '');
  assert.equal(start('Agent', { subagent_type: 'general-purpose' }).out, '');
  assert.equal(fs.existsSync(path.join(tmp, 'data-a', 'subagents.log')), false);
});

test('agent: starter model limits the subagent model', () => {
  const env = { CLAUDE_PLUGIN_DATA: path.join(tmp, 'data-b') };
  const tr = (model) => transcript([asst(5), { type: 'assistant', message: { role: 'assistant', model } }, { type: 'user' }]);
  const start = (model, starter, sub) => {
    const inp = { session_id: 'sb', cwd: tmp, tool_name: 'Agent', tool_input: { model, prompt: `${model} ${starter} ${sub} ${Math.random()}` } };
    if (starter) inp[sub ? 'agent_transcript_path' : 'transcript_path'] = tr(starter);
    if (sub) inp.agent_id = 'a1';
    const r = runHook('PreToolUse', JSON.stringify(inp), env);
    return r.json ? r.json.hookSpecificOutput.permissionDecision : r.out;
  };
  assert.equal(start('opus', 'claude-opus-4-1'), '');
  assert.equal(start('opus', 'claude-sonnet-5-5'), 'deny');
  assert.equal(start('haiku', 'claude-sonnet-5-5'), '');
  assert.equal(start('sonnet', 'claude-haiku-4-5'), 'deny');
  assert.equal(start('fable', 'claude-opus-4-1'), 'deny');
  assert.equal(start('fable', 'claude-fable-5'), 'deny');
  assert.equal(start('opus', 'claude-fable-5'), '');
  assert.equal(start('', 'claude-haiku-4-5'), '');
  assert.equal(start('opus', ''), '', 'unknown starter, main');
  assert.equal(start('opus', '', true), 'deny', 'unknown starter, subagent');
  assert.equal(start('sonnet', '', true), '');
  assert.equal(start('opus', 'claude-opus-4-1', true), '', 'subagent transcript preferred');
});

test('agent: effort above high is refused, in any case', () => {
  for (const e of ['max', 'xhigh', 'MAX', 'ultra']) assert.match(R.decideAgent({ effort: e }).deny, new RegExp(`effort "${e.toLowerCase()}" is not allowed`));
  for (const e of ['low', 'medium', 'high', 'HIGH']) assert.equal(R.decideAgent({ effort: e }).deny, undefined, e);
  assert.equal(R.modelClass('claude-opus-5-5'), 'opus');
  assert.equal(R.modelClass('inherit'), 'other');
  assert.equal(R.modelClass(''), 'unset');
});

// ---------- general only ----------

test('general: no company or governance hooks, agents or skills', () => {
  const root = path.join(here, '..');
  // a folder that looked "managed" to work-governance is handled like any other
  const proj = fs.mkdtempSync(path.join(tmp, 'managed-'));
  fs.mkdirSync(path.join(proj, '.claude'));
  fs.writeFileSync(path.join(proj, '.claude', 'token-saver.json'), JSON.stringify({ managedBy: 'company-template' }));
  fs.writeFileSync(path.join(proj, 'company.json'), '{}'); fs.writeFileSync(path.join(proj, 'co.mjs'), '');
  const big = path.join(proj, 'big.txt'); fs.writeFileSync(big, 'x'.repeat(100000));
  assert.equal(runHook('PreToolUse', JSON.stringify({ cwd: proj, tool_name: 'Read', tool_input: { file_path: big } })).json.hookSpecificOutput.permissionDecision, 'deny');
  // a subagent editing a file named like a config is not this plugin's business
  assert.equal(runHook('PreToolUse', JSON.stringify({ session_id: 'g2', agent_id: 's', cwd: tmp, tool_name: 'Write', tool_input: { file_path: '/p/.claude/token-saver.json' } })).out, '');
  assert.equal(fs.existsSync(path.join(root, 'agents')), false, 'no pinned agents');
  assert.equal(fs.existsSync(path.join(root, 'bin')), false, 'no settings doctor');
  assert.deepEqual(fs.readdirSync(path.join(root, 'skills')).sort(), ['diagnose', 'handoff']);
  for (const f of ['hooks/rules.mjs', 'hooks/hook.mjs', 'README.md', 'skills/handoff/SKILL.md', 'skills/diagnose/SKILL.md', '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /work-governance|company|managedBy/i, f);
  }
});

test('session start: state files older than 7 days are removed, newer ones kept', () => {
  const data = path.join(tmp, 'data-clean');
  for (const sub of ['relay', 'starts']) fs.mkdirSync(path.join(data, sub), { recursive: true });
  const files = { old: ['fail-a.json', 'warned-a', 'relay/r-a.json', 'starts/s-a.json'], fresh: ['fail-b.json', 'warned-b', 'relay/r-b.json', 'starts/s-b.json'] };
  const eight = (Date.now() - 8 * 864e5) / 1000;
  for (const f of files.old) { fs.writeFileSync(path.join(data, f), '{}'); fs.utimesSync(path.join(data, f), eight, eight); }
  for (const f of files.fresh) fs.writeFileSync(path.join(data, f), '{}');
  runHook('SessionStart', JSON.stringify({ session_id: 'c', cwd: tmp }), { CLAUDE_PLUGIN_DATA: data });
  for (const f of files.old) assert.equal(fs.existsSync(path.join(data, f)), false, 'removed ' + f);
  for (const f of files.fresh) assert.equal(fs.existsSync(path.join(data, f)), true, 'kept ' + f);
});
