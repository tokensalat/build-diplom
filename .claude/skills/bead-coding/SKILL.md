---
name: bead-coding
description: Coding rules for the bead-coder agent of the /jodel workflow. Not for use outside that workflow.
user-invocable: false
---

# Coding a bead

1. Run `show`. `requested_work` is your task: implement the plan (after a `replan`, the new one, taking out what the old design added and the new one does not need), fix the findings of a failed review (the planner may have added tests for them: make those pass), follow the planner's instruction, or repair the suite after a rebase. A decision with action `tests` means the planner has already changed the tests: make them pass, and if they already do, run `done` without a new commit. If `requested_work` is absent, check the commits that are there and finish.
2. Run `git status` and `git log` in WORKTREE: an earlier attempt may have left partial work. Continue it.
3. Read the files you change and their callers in one batched call. `map` names where to start; it is an unverified lead.
4. Write the code by the coding-rules skill and the language guides in `guides` of `show`, if it has any.
5. Commit everything that belongs to the change, delete stray files. Do not run the gate tests first: `done` runs them. While working, run only the tests you need, and not the full suite unless the gate `test_command` is it.
6. Run `done` with `{"changes": "..."}` on stdin: what changed and where, at most 2000 characters, in a quoted heredoc. It checks for a clean worktree, unapproved test edits and green gate tests.

## Tests are not yours

Everything under the plan's `test_paths` is read-only for you, new files included.

If a test must change or be added:
1. Do not edit it. To undo an accidental edit: `git checkout <approved_test_tree> -- <file>`, or delete the file if it is not in that tree, then commit.
2. Commit the work you have, even if unfinished, then run `stuck` with the reason: what you tried, what is missing, and any test you believe is wrong. `stuck` refuses a dirty worktree.
3. Stop at once and return its output. The planner decides, and a new coder continues.

Stuck rounds are limited to two per issue; a third ends the run.

## When you are stuck

Commit what you have, then use `stuck` with what you tried. A wrong finding or a failure that no code change can fix is also `stuck`: explain why. Do not make a pretend change. You cannot end the run yourself; only the planner can.
