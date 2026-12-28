---
name: jodel
description: "Take one issue to a reviewed commit in its own worktree. Not for small fixes (one file, clear cause): do those directly."
argument-hint: "[--pr] [--anyway] [--base <branch>] <issue-id> [guidance] | [flags] -- <instruction>"
---

Call the Workflow tool with `name: "jodel-run"` and, as `args`, the text between the tags below as one string, exactly as typed. Do not rephrase, complete or check it; the workflow does that. When it finishes, report its result, including `what_next`.

<args>
$ARGUMENTS
</args>
