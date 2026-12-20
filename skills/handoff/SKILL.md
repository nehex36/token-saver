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

Then give the user the line to send in the fresh conversation: `read <that path> and continue`. In the Claude desktop app, replace this conversation: start a fresh session (`start_session`, context "fresh") with that line as its prompt, detach it (`detach_session`) so it is top level and reports to no one, then archive this conversation (`archive_session` "self"; the user approves, and it can be brought back). A session started with `start_session` alone nests under this one and reports back to it, so it is not a replacement. In a terminal, ask the user to start a fresh conversation with that line. If this conversation is compacted before that, the note is given back to it after the compaction (the session id stays the same).
