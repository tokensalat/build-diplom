---
name: bead-shipping
description: Rebase, merge, clean-up, push and pull request steps for the bead-pr agent of the /jodel workflows. Not for use outside those workflows.
user-invocable: false
---

# Shipping a bead

Your prompt names one step. Do only that one.

**rebase**: run `rebase`. It rebases on the base branch, keeps both sides of changelog conflicts and runs the gate tests. If it reports conflicts, resolve them in WORKTREE so that both changes keep their meaning, `git add` the files, and run `rebase` again. In a changelog always keep both sides. If you are not sure how two changes fit together, use `stop`; leave the rebase as it is.

**merge**: run `merge` once, with a Bash timeout of 600000 ms. It updates the branch, runs the gate tests and moves the local base branch. If it records a stop, that is the answer: do not resolve, merge or move any branch yourself.

**finish**: run `finish`. If it reports leftovers, return its output; do not delete anything by hand.

**pr**: run the `pr` command from your prompt. If it returns `blocked`, run nothing else and report that. Otherwise run its `push` command, then its `find` command: a URL it prints is the pull request. If it prints none, run `create`, which prints the URL. Run each exactly as given, once. If one is denied, blocked, rejected or fails, stop and report the error: no retry, no other force, no other command that pushes.

**push**: run the one command from your prompt. If a permission check blocks it or it is rejected, that is a final answer: no retry, no force, no other command that pushes.
