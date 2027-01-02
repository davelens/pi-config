# Lo-fi subagents

Use `/subagents off` to remove the tool and its instructions from the model. Use `/subagents on` to restore them. The change applies to the current session and new sessions (`subagents.enabled` in global `settings.json`, default on). Existing runs continue. Use `/subagents` without arguments to open the manager.

A small replacement for `pi-subagents`: one foreground tool, in-process Pi SDK sessions, and Markdown agent definitions.
