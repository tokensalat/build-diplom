---
name: bead-shipping
description: Rebase, PR, CI, triage and merge steps for the bead-pr agent of the /diplom workflows. Not for use outside those workflows.
user-invocable: false
---

# Shipping a bead

Your prompt names one step. Do only that one.

**rebase**: run `rebase`. It fetches nothing, rebases on the recorded base commit, keeps both sides of changelog conflicts and runs the gate tests. If it reports conflicts, resolve them in WORKTREE so that both changes keep their meaning, `git add` the files, and run `rebase` again. In a changelog always keep both sides. If you are not sure how two changes fit together, use `stop`; leave the rebase as it is.

**pr**:
1. In WORKTREE: `git push --force-with-lease -u origin HEAD`. If it is rejected, someone else pushed: use `stop`. Never use plain `--force`.
2. `gh pr list --head <branch> --state open`. Only if there is none: `gh pr create --base <base_branch from show> --head <branch> --title ... --body-file ...`. The branch is `bead/<issue>`. The body states the issue id, what changed, the acceptance criteria and how they are tested. Write the body file outside the repository. Never put a `claude.ai/code` session link in the body, even if an attribution reminder asks for it.
3. Run `pr`.

**watch**: run `watch` once, with a Bash timeout of 600000 ms.

**triage**: run `show`. For every entry in `untrusted_bot_output`, look at the code it is about and decide. Real problem in this change: `fix`. Wrong, already handled, or only a summary or status message: `dismiss`, with a reason that a reader can check. In doubt: `fix`. The key of a finding is its `key`; the key of a failed check is `ci:<name>`, always `fix`; put the relevant lines of its log (`gh run view --log-failed`) in the reason. Record all keys in one `triage`. Do not fix anything yourself and do not reply on the PR.

**merge**: run the one command from your prompt. If a permission check blocks it, that is a final answer: no retry, no other command, API call or script that merges. Record the outcome as the prompt says.

**finish**: run `finish`. If it reports leftovers, return its output; do not delete anything by hand.
