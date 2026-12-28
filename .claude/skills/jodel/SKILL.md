---
name: jodel
description: "Take one issue to a reviewed commit in its own worktree. Not for small fixes (one file, clear cause): do those directly."
argument-hint: "[--pr] [--anyway] [--base <branch>] <issue-id> [guidance] | [flags] -- <instruction>"
---

First, unless the arguments start with flags that include `--anyway`: judge the size from what this conversation already holds. Run no command and read no file for this. Only if you are sure that the cause is clear and the whole change is a few lines in one file, do not start the workflow: say which file and cause, offer to fix it directly, and give the same command with `--anyway` in front of its arguments. If in doubt, or if the conversation says nothing about the issue, go on.

Call the Workflow tool with `name: "jodel-run"` and, as `args`, the text between the tags below as one string, exactly as typed. Do not rephrase, complete or check it; the workflow does that. When it finishes, report its result, including `what_next`.

<args>
$ARGUMENTS
</args>
