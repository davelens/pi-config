---
description: Process an ActiveCollab task by answering, implementing or reporting each requirement
argument-hint: "<task ID> [#comment]"
---
Process ActiveCollab task $@. Stay read-only on the ActiveCollab side: never post comments or change task status.

1. Read the task with the `ac-read-task` skill. **Done:** its requirement list and earlier commits are in hand.
2. When I doubt an earlier decision or the brief contradicts current behaviour, search older tasks and comments with `ac-search-history` before changing anything.
3. Classify each requirement and act on it:
   - **Question/investigation**: answer it with evidence (code, local data, git history).
   - **Change**: implement it following the project's memory and conventions (branching, migrations, tests, commit trailer).
   - **Unclear or out of scope**: ask, or report it as open.

**Done:** every requirement from step 1 is marked done, answered, or open, and the report back says which.
