# token-saver

General token-saving hooks for Claude Code, for any project and any conversation. Needs Node 20 or newer. No dependencies, no network, no changes to your settings.

It adds no agents and changes no workflow: it stops tokens from being spent on output nobody needs, and keeps subagents from running on a costlier model than the conversation that started them.

## What it does

- **Read gate.** Lock files, `*.min.js`, `*.min.css` and `*.map` are refused. A read with no `offset` and no `limit` of a text file over 32,000 bytes is refused and answered with an outline (at most 40 lines) and the advice to read a range.
- **Noisy commands.** `pytest`, `jest`, `vitest`, `npm test`, `cargo test`, `go test`, `npm install`, `pip install` and an unbounded `git log` are rewritten so the output goes to a log file in the temp folder; only 40 lines and the exit code come back (the real exit code is kept). A command containing any of `; & | > < ` $ ( ) { } @` or a line break is never rewritten. The rewritten command looks different from your permission rules, so Claude Code may ask you to approve it. Set `rewriteAutoApprove` to skip that prompt for a test run started through something already in the project (`npm test`, `npm run <script>`, `pytest`, `cargo test`, `go test`) whose every argument is a plain flag or word (no URL, path separator or quote). An install is still rewritten but never approved by the plugin, and neither is any other rewrite: those get no decision, so the normal permission flow applies.
- **Two-attempt stop.** The second failure in a row of the same command tells Claude to stop editing and write three hypotheses with one read-only check each, instead of burning tokens on a third guess.
- **Handoff nudge.** Once per session, when the conversation passes 150,000 tokens, Claude is told to carry the request in hand through to the end (never stop partway), then write a 15-line note to this conversation's own file, `.claude/scratch/handoffs/<session_id>.md`, and give you the line `read <that path> and continue`. Conversations running side by side never share a note. In the Claude desktop app Claude starts the replacement as a fresh session, titled with the old title plus the next number ("Name", "Name 2", "Name 3"), detaches it so it sits at the top level, and ends the old conversation with a last line pointing to it ("replaced by [title](#id); continue there"); it never archives a conversation. In a terminal it asks you to start one. If the conversation is compacted first (Claude Code's auto-compact), the SessionStart hook gives the conversation its own note back, since the session id stays the same across a compaction.
- **Subagent context cap.** A subagent past 100,000 tokens is told once to finish the step it is on, and only if work remains, write a 15-line handoff to its own file, `.claude/scratch/handoffs/<session_id>-<agent_id>.md`, and end its reply with `RELAY`. No tool is ever refused for being past the cap. The parent starts a replacement with the handoff path. The main conversation is never capped.
- **Subagent model and effort.** The conversation that starts a subagent picks its model: haiku for lookups, sonnet for bounded work, opus for judgement. A subagent may not outrank its starter: opus or flagship starters may pick opus, sonnet or haiku, sonnet may pick sonnet or haiku, haiku only haiku, and nobody may pick fable or mythos. If the starter's model cannot be read, sonnet and haiku are allowed, and opus only from the main conversation. A start with no model is always allowed (the agent's own or default model applies). Effort above high is refused.
- **Runaway-start guard.** A third start of the same agent with the same task is refused (prompts compared ignoring case, spacing and digits, over the last 30 starts of that caller), and so is a start past 40 (main conversation) or 10 (one subagent run) within the last 10 minutes. These are ceilings for a run that went wrong, not working limits.
- **Start text.** Five short rules and a note on `RELAY`, under 90 words: read ranges, batch read-only calls, keep small work out of subagents, the subagent model rule and the two-attempt stop.
- **Skills** (typed by you): `/token-saver:handoff` and `/token-saver:diagnose`.

## When to hand off

token-saver speaks once, at the mark (400,000 tokens by default; change it with `handoffTokens`). Up to that point each conversation decides for itself, with no hook involved:

- Little work remains (a few edits and one check from done, and the conversation still holds the files in mind): finish it, do not hand off.
- A lot remains (several separate steps, new code to learn, a long test cycle), or the conversation is getting confused (repeating steps, losing track of what was tried or decided, contradicting earlier facts, re-reading the same files): hand off now.
- A new, unrelated request while the context is already long: hand off.
- In doubt: finish first if the finish is close, otherwise hand off. Say the decision and the reason in one short line.

At the mark the hook is the hard limit: finish the request in hand, then hand off, whatever is left.

## Change thresholds

Create `.claude/token-saver.json` in the project:

    { "readMaxBytes": 32000, "allowExtensions": [".csv"], "handoffTokens": 400000, "subagentCapTokens": 100000, "rewriteAutoApprove": false, "maxStartsMain": 40, "maxStartsSubagent": 10, "loopDetector": true }

Every key is optional. `allowExtensions` lifts both the size gate and the lock/minified/map refusals for those extensions. The project root is `CLAUDE_PROJECT_DIR` when set, else the nearest folder above the working directory that has `.claude/token-saver.json`, `.claude/settings.json` or `.git`.

## Limits

On its own internal error the plugin stays silent and lets the call through: it saves tokens, it is not a security boundary. State (failure counts, start counts, relay flags) lives in the plugin data folder and is cleaned after 7 days.

Each hook starts `node` once per event, which adds a few tens of milliseconds to every tool call.

## Install

Open a terminal and run these two lines, one after the other:

    claude plugin marketplace add nehex36/token-saver
    claude plugin install token-saver@token-saver

Then, inside a Claude Code conversation, type `/reload-plugins` (or start a new conversation).

To try the plugin for one session without installing it: `claude --plugin-dir /path/to/this/folder`.

Test the hooks with `node hooks/test.mjs`.
