---
name: handoff
description: Write a handoff note so a fresh conversation can continue.
disable-model-invocation: true
---
Write this conversation's own note, `.claude/scratch/handoffs/${CLAUDE_SESSION_ID}.md` (create the folder if needed; if no id shows in that path, use the path the token-saver notice gave). Never write another conversation's note or a shared `HANDOFF.md`. Finish the request in hand first: never stop partway to write it. At most 15 lines:

1. Goal, one line.
2. Done, with file paths.
3. Next step, one line.
4. Files that matter, with line ranges.
5. Decisions already made and why.
6. Open questions or blockers.
7. The check that shows the work is finished.

Write facts only: no history of attempts, no pasted output.

Then give the user the line to send in the fresh conversation: `read <that path> and continue`. Only once the note is written: if you have a tool that clears this conversation (in the Claude desktop app, `clear_session` with `session_id` "self"), you may clear it yourself; otherwise ask the user to type `/clear`.
