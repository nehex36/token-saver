---
name: handoff
description: Write a handoff note so a fresh conversation can continue.
disable-model-invocation: true
---
Write `.claude/scratch/HANDOFF.md` (create the folder if needed). At most 15 lines:

1. Goal, one line.
2. Done, with file paths.
3. Next step, one line.
4. Files that matter, with line ranges.
5. Decisions already made and why.
6. Open questions or blockers.
7. The check that shows the work is finished.

Write facts only: no history of attempts, no pasted output.

Then tell the user: start a fresh conversation (`/clear`) and begin by reading `.claude/scratch/HANDOFF.md`. Stop; do not continue the task in this conversation.
