---
description: Name the current session, like /skill:session-cleanup but for this session only
---
Close out the current session. This invocation authorizes naming it; do not ask for confirmation.

Read `~/.config/agents/skills/pi/session-cleanup/SKILL.md` and follow its rules, with these changes:

- Pass `--current` to every helper call: `inspect --current` and `apply --current`. Never touch other sessions.
- When `unnamed` is empty, the session already has a name: say so and stop.
- Never trash the current session; the plan only holds one `rename` entry.
- Base the name on the whole conversation, not on this command.

Report the new name in one line.
