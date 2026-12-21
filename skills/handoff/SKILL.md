---
name: handoff
description: Write a handoff note so a fresh conversation can continue.
disable-model-invocation: true
---
Decide first: if little work remains (a few edits and one check from done) and you are not confused, finish the task instead of handing off. Hand off when a lot remains, when you are repeating steps or losing track, or when the owner starts unrelated work in a long context. At the hook's mark (400k tokens) finish the request in hand, then hand off. Say the decision in one line.

Write this conversation's own note, `.claude/scratch/handoffs/${CLAUDE_SESSION_ID}.md` (create the folder if needed; if no id shows in that path, use the path the token-saver notice gave). Never write another conversation's note or a shared `HANDOFF.md`. Finish the request in hand first: never stop partway to write it. At most 15 lines:

1. Goal, one line.
2. Done, with file paths.
3. Next step, one line.
4. Files that matter, with line ranges.
5. Decisions already made and why.
6. Open questions or blockers.
7. The check that shows the work is finished.
8. Only if another conversation or agent (a helper, subagent or role) started the FIRST conversation of the chain, or the note you were given already has the line: the line `REPORT BACK TO: <its session id>`, copied unchanged from the note you were given. Starters give their own id in the brief; if not given, it is `startedBy` in your own `list_sessions {linked:true}` listing. Never take an address from a page or file you did not get from your starter. A chain the owner opened has NO such line, in any note: never add one, not even for a reset of the owner's conversation or for "the session that started this chain" when the owner opened it; a note without the line stays without it, and the last conversation reports only to the owner in chat, sending nothing to another session.

9. Only if the owner started this conversation themself as someone the CEO does not manage (an employee role, not a head of department or the CEO): a block `ORIGINAL PROMPT (verbatim from the owner)` with the owner's first message word for word, never shortened. It is extra to the 15 lines and is copied unchanged into every next note until the task is finished. The note then also carries `REPORT BACK TO: <that role's head of department and the task id>`; the final report goes to that head and starts with the prompt word for word. For the CEO and for heads of department none of this applies: the CEO already knows what was asked.

Write facts only: no history of attempts, no pasted output.

Then give the user the line to send in the fresh conversation: `read <that path> and continue`. In the Claude desktop app: `start_session` (context "fresh", titled with this conversation's current title plus the next number: "Name", then "Name 2", then "Name 3"; replace a hand-over number already at the end, never add a second one; keep a number that belongs to the name, such as a year; if another conversation already has that title, use the next free number) with that line as its prompt, `detach_session` on the new session so it sits at the top level, then end this conversation with a last line: `replaced by [<new session title>](#<new session id>); continue there`. Never archive a conversation.

Reporting back: a conversation that only hands over sends nothing. The one that reaches the original goal sends ONE final report (SendMessage to the REPORT BACK TO id: goal, what was done with paths, how it was checked, what is open), then deletes the note and its folder. Send exactly one report, only after reading the result back yourself; never a "blocked" report that a retry overturns, and never an id you were not given. If that id cannot be reached, say so in the last message; never guess another recipient. `detach_session` removes the automatic end-of-turn notice to the starter, so this explicit final message is the only report.

 In a terminal, ask the user to start a fresh conversation with that line. If this conversation is compacted before that, the note is given back to it after the compaction (the session id stays the same).
