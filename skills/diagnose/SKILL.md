---
name: diagnose
description: Two-attempt stop: three hypotheses, one read-only check each.
disable-model-invocation: true
---
Stop editing now. Do not try a third variant of the same fix.

1. State the exact failure in one line (command, error text).
2. Write three hypotheses for the cause. Make them different from each other, not three versions of one idea.
3. For each, name one read-only check: a file read, a grep, or a harmless command. No edits.
4. Run the checks. Report what each showed.
5. Name the hypothesis the evidence supports. If none, say what you still do not know and ask the user.
6. Only then change one thing, and run the original command again.

Keep the whole diagnosis under 150 words.
