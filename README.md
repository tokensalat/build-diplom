# build-diplom

> *"Da hat man was Eigenes."*
>
> Frei nach Loriot

A workflow for [Claude Code](https://claude.com/claude-code) that takes one issue to a reviewed commit in its own git worktree.

An agent that writes the code, the tests and the verdict can weaken a test or call unfinished work done. Here these are separate jobs: one agent plans and writes tests that must fail first, another writes the code and may not change those tests, and a third reviews the result. A script, not an agent, runs the tests and decides which step comes next.

You get a commit to look at, or with `--pr` a pull request. Merging is a separate command that only you start. An interrupted run resumes with the same command.

## Commands

| Command | What it does |
| :- | :- |
| `/jodel <issue>` | Works on the issue until a reviewed commit is in its worktree. Never merges; pushes and opens a PR only with `--pr`. Stops early if the change looks tiny. |
| `/jodel -- <instruction>` | The same without an issue, so `bd` is not needed. |
| `/jodel-merge <issue> [instructions]` | Merges that branch into your local base branch and cleans up. Pushes only if you ask. |

An issue is a [beads](https://github.com/gastownhall/beads) issue, read with `bd`.

## Install

You need `node` 18+, `git` 2.40+, `bd` (not for `/jodel -- <instruction>`), and a repository with a remote `origin`. `--pr` also needs `gh`, logged in, and `origin` on GitHub.

    git clone https://github.com/tokensalat/build-diplom && cd build-diplom
    mkdir -p ~/.claude/workflows ~/.claude/agents ~/.claude/skills
    cp -rn .claude/workflows .claude/agents .claude/skills ~/.claude/     # -n: never overwrites

Then start a new session, or run `/reload-skills`.

- **On the Pro plan, turn on "Dynamic workflows" in `/config`**, or `/jodel` cannot run. It is a small skill that starts the `jodel-run` workflow.
- To upgrade, first delete the old `bead*`, `coding-rules`, `diplom*`, `guided-coder` and `jodel*` files in the three folders, because `-n` skips existing files. This also removes the former `/bead` commands.
- If you already have a `scout.md`, keep it; `/jodel` uses yours.
- With `CLAUDE_CONFIG_DIR`, use that directory instead of `~/.claude` everywhere here.
- Do not also keep copies in a repository's own `.claude/`, or you run a mix of both.

Nothing is added to a repository's tracked files. State and worktrees go to `.claude/state/` and `.claude/worktrees/` in its main checkout. If they are not ignored yet, the tool lists them in that clone's `.git/info/exclude`.

### Permissions

Merge this into the existing `~/.claude/settings.json`; do not replace the file. The deny rule belongs to the reset below. The allow rules are optional and save prompts; replace `/home/you`.

    { "permissions": {
        "deny":  ["Bash(*human-reset*)"],
        "allow": ["Bash(node ~/.claude/skills/bead-state/bead.mjs *)",
                  "Bash(node \"/home/you/.claude/skills/bead-state/bead.mjs\" *)"] } }

The first step uses the `~` path and later steps the absolute one, hence two rules. You may also want to allow a repository's test command. The tool itself fetches, rebases, moves the local base branch on `/jodel-merge`, and runs `bd close` and `bd create`; a push or PR is always a plain visible command.

## Use

    /jodel bd-12
    /jodel bd-12 keep the public API as it is, and look at the parser first
    /jodel --base release-2 bd-12
    /jodel --anyway bd-12
    /jodel --pr bd-12
    /jodel -- add a --version flag to the CLI
    /jodel-merge bd-12

**Tiny changes.** `/jodel` first judges from what your session already knows, without searching. If the fix is clearly tiny, it offers to make it directly and starts nothing. Otherwise, before the first plan, the scout judges the size. If it is sure the cause is clear and the change is a few lines in one file, the run stops and tells you to fix it directly. `--anyway`, before the issue or `--`, skips both checks. Both are guesses, the scout's one by Haiku from a search.

**Pull request.** With `--pr`, a run that ends ready pushes `bead/<issue>` and opens a PR against the base branch. Its text is the issue title, the acceptance criteria and the coder's notes on the changes. It also works on an issue that is already ready. A later run updates the branch and opens no second PR. If the branch started from local commits that are not on `origin`, nothing is published. You merge the PR on GitHub and close the issue yourself; `/jodel-merge` is for merging locally.

**Config file.** Optional `.claude/diplom.json` in the repository's main checkout. All keys are optional (`risky_paths` is described under [Judging runs](#judging-runs)):

    { "base": "release-2", "setup": "npm ci --prefer-offline", "build": "npm run build", "test": "npm test" }

| Key | Effect |
| :- | :- |
| `base` | Works like `--base`, which wins over it. Fixed for an issue once its worktree exists. |
| `setup` | Runs in each new worktree, and again after a rebase, to install what git does not carry, such as `node_modules`. Its output must be ignored by git. A failure in a new worktree stops the run. After a rebase, `/jodel` hands it to the coder and `/jodel-merge` stops with `not_green`. |
| `test` | The gate test command, instead of the one the planner would pick. It must run new test files too. |
| `build` | Runs before the tests at every gate. A failed build counts as red. |

`risky_paths`, `setup`, `test` and `build` are read live, so a change also reaches issues in progress. Any other key is refused.

**Base branch.** The default is `master` if `origin` has it, else the default branch of `origin`. `--base <branch>` picks another one. Work starts from your local branch when it is ahead of `origin`, so it includes what you merged but have not pushed, else from `origin`'s. If the two have diverged, the tool stops until you bring the local one up to date. The base cannot change once the worktree exists.

**Extra guidance.** The first word is the issue; the rest, up to 4000 characters, is guidance for every role in `/jodel`. It is saved in the state file, so later runs still follow it. New text on a later run is added, and where entries disagree the last one counts; to drop earlier guidance, say so. It reaches steps that have not run yet: it does not reopen a recorded plan or tests, and does nothing by itself on an issue that is ready or stopped at a limit. It cannot change roles, limits, gates or the test-change protocol. The instructions of `/jodel-merge` are separate and not saved.

**Without an issue.** The instruction can have at most 4000 characters. The run is named `task-<words>-<hash>`; resume it with that id or the same text, and merge it with `/jodel-merge <that id>`. Follow-ups are listed in the report, not filed, and no next issue is recommended.

**Merging.** `/jodel-merge` rebases the branch if the base moved, runs the gate tests, fast-forwards your local base branch, closes the issue, removes the worktree, files follow-ups and recommends the next issue. If the rebase conflicts, the tests are red or the result needs a new review, it leaves the base branch as it was; run `/jodel` again, then `/jodel-merge`.

    /jodel-merge bd-12 push it
    /jodel-merge bd-12 squash into one commit and keep the worktree

Instructions can ask for three things: push the base branch afterwards, merge as one commit, keep the worktree. Anything else, such as opening a PR, force-pushing, skipping tests or another target branch, is refused before anything happens. To get a PR instead, run `/jodel --pr <issue>`.

## How it works

1. **Scout:** searches the code, and stops the run if the change looks tiny.
2. **Plan:** Opus challenges it; a failed challenge sends it back, the revised plan is challenged too, and a second failure stops the run. It also fails a plan that builds a second path next to code that could be extended. Defects the planner sees and leaves out become follow-ups.
3. **Tests:** written first, and they must fail.
4. **Code:** the coder may not change the tests.
5. **Review:** by Opus.
6. **Rebase:** only if the base moved.
7. **Pull request:** only with `--pr`.

| Role | Model | Agent |
| :- | :- | :- |
| Search the code before the first plan | Haiku | `scout` (read-only) |
| Plan, tests, decisions on a stuck coder, next issue | Sonnet | `bead-planner` |
| Implement and fix | Haiku | `bead-coder` (skills `bead-state`, `coding-rules`, `bead-coding`) |
| Rebase, merge, clean-up, push, pull request | Haiku | `bead-pr` (skills `bead-state`, `bead-shipping`) |
| Challenge the plan, review | Opus | `bead-reviewer` (no Edit or Write tool) |

The `coding-rules` skill holds the quality rules that the coder and reviewer share, with one guide per language next to it (so far `ts.md` for TypeScript and JavaScript). `bead.mjs` picks the guides by file name. To use the same rules outside `/jodel`, start the `guided-coder` agent. To add a language, write its guide and add one line to `guides.mjs`.

The workflow scripts cannot touch files, so the gates live in `.claude/skills/bead-state/bead.mjs`. It derives the next step from the state file plus git, and refuses any step out of order.

### Scout

`start` saves the output of `bd show` to `.claude/state/<issue>.issue.txt`, because the scout can only read and search. Its notes go into the planner's prompt as unchecked data and are not kept in the state file. It runs only while there is no plan, so a run that has one is never stopped as tiny. If it fails, planning goes on without it.

### Tests and review

A review finding blocks only if it is a regression, an unmet plan criterion, an unapproved or weakened test, or a concrete quality fault: a result that is right only by accident, a copy of an existing helper's logic, a test that cannot reasonably be maintained, or a change the task does not need. A failed review records a summary.

The gate tests are the plan's `test_command`, which is not the full suite unless the plan says so. The tests step may replace it so that new test files are run.

After a failed review, the planner first writes the tests the findings need, or records `none` with a reason, and only then the coder starts. These are not counted against any limit. A new test must fail, unless it only pins behaviour that already holds and says so (`passes_already`).

A red gate run is repeated once. If the repeat is green, the run goes on and the gate records the first run's tail as `flaky`, which the reviewer sees. If it is red twice, the step is refused.

A rebase keeps the review only if the result equals what git merges on its own, changelogs aside, and the gate tests are green. Changelog conflicts keep both entries, with the blank line between them restored. A resolved conflict or any fix goes back to Opus.

## Ready means

Opus passed exactly this commit (or it was rebased without any change of its own), the gate tests are green and the branch contains the base branch. No CI and no review bot has seen it, and the gate tests are not the full suite unless the plan or the config says so.

## Limits

Counted per issue:

- 3 Opus reviews up to the first pass. After two failed ones the planner plans again with a different design. A failed review that names only a changelog, readme or docs page goes straight to the coder and does not count towards that.
- 1 failed plan challenge. A second one stops the run.
- 2 Opus reviews after it. They cover every change made then: conflicts or breakage from a rebase. Unused reviews do not carry over.
- 2 stuck rounds. A coder that cannot finish records `stuck`; the planner decides each one. The third stops the run.

### Resetting a limit

Only you do this, in your own terminal, outside Claude Code (the `!` prefix inside a session does not work either). From anywhere in the repository:

    node ~/.claude/skills/bead-state/bead.mjs human-reset <issue>

It works only when the issue is stopped at a limit, shows what was used, and asks you to type the issue id. It then appends a `reset` record. All limits count from that record on; the history stays. `/jodel <issue>` continues where it stopped. Every later report lists the resets with their time, so you would notice one that is not yours.

The deny rule `Bash(*human-reset*)` from the install section goes with this. Deny rules in settings also apply to subagents, workflow agents included.

What keeps agents out: the tool refuses without a real terminal and refuses in any process that a Claude Code tool started (`CLAUDE_CODE_CHILD_SESSION`, Claude Code 2.1.172+), and the deny rule blocks the command text. What this does not stop: an agent that sets out to cheat can hide the command text, clear the variable and fake a terminal, or write a `reset` line into the JSONL with its own script. An agent with a shell under your user account has your file access, so only a sandbox or a separate account would close that.

## When it stops

Running the same command again resumes; finished steps are not redone. At a limit it stops again until you reset it, and on `looks_tiny` until you add `--anyway`.

| reason | what to do |
| :- | :- |
| `review_limit`, `later_review_limit`, `test_change_limit` | Read the report. Then reset the limit (above) and run `/jodel` again, or finish and merge by hand. To start over: remove the worktree, the `bead/<issue>` branch and the state file. |
| `not_ready`, `merge_conflict`, `not_green`, `needs_review` | `/jodel-merge` left the base branch alone. Run `/jodel`, then `/jodel-merge`. |
| `not_merged` | The local base branch could not be moved, usually because your checkout has changes in the same files. Commit or stash them, run `/jodel-merge` again. |
| `looks_tiny` | Fix it directly, or run again with `--anyway`. If you fix it yourself, remove the worktree, the `bead/<issue>` branch and the state file. |
| `unsupported_instructions` | Nothing happened. Ask only for push, squash or keep. |
| `cleanup_incomplete` | Merged, but something is left, such as a dirty worktree. Fix it, run `/jodel-merge` again. |
| anything else | A role gave up or a gate refused; the text says why. Fix it, run again. |

Do not run two workflows on one issue at once: the state file is protected, the shared worktree is not.

## State file

`.claude/state/<issue>.jsonl`. Append-only. Every record has `seq, ts, run, type`. Only the newest run may write; an older one is refused.

| type | written by | content |
| :- | :- | :- |
| `run`, `worktree` | tool | start of a run; worktree path and branch |
| `guidance` | you | the extra text given to `/jodel` |
| `task` | tool | the instruction of `/jodel -- <instruction>` |
| `base` | tool | the branch given with `--base` |
| `plan` | Sonnet | criteria, test command, `test_paths`, notes, optional `map` and `probe`; the last one counts. The first one also has `skip` |
| `challenge` | Opus | pass, findings on the plan |
| `tests` | Sonnet | commit of the approved tests, its base, proof that they fail; or `none` with a reason |
| `stuck` | Haiku | the coder's reason it cannot finish; may say a test is wrong |
| `decision` | Sonnet | the planner's answer: `tests` (it changed the tests), `instruct` or `stop` |
| `done` | Haiku | commit with green gate tests and unchanged test files; optional `changes` |
| `setup` | tool | a successful `setup` command and its duration |
| `gate` | tool | HEAD and command of each green gate run; `flaky` holds the first run's tail when a rerun was needed |
| `review` | Opus | commit, pass, summary if failed, findings, follow-ups |
| `rebase` | Haiku | from, to, whether the review carries over, problems |
| `stop` | any | reason and detail |
| `pr` | tool | the commit handed over for a PR |
| `reset` | you | the limit that was hit and what was used |
| `merged`, `followup`, `finished` | Haiku | `/jodel-merge` progress; `merged` has the commit and base branch. Its `run` record has `squash` and `keep` |

## Judging runs

Besides the state file:

- `.claude/state/log/<issue>.jsonl`: one line per tool call with `cmd`, `run`, duration `ms` and, if refused, `error`. `show` lines have no `run`.
- `run` records hold the Claude Code `session` id (its transcripts have the models and token counts), a `version` hash of the installed workflow and the config in effect.
- `gate` records hold the duration of the test run; `done` records hold the lines added and removed per file.

**Skipping the plan challenge** is being measured, not done: the challenge always runs. The first plan records `skip`: the planner's recommendation, the facts it gave, and `vetoes`, computed by the tool.

| veto | when |
| :- | :- |
| `recommend` | the planner did not say `no-challenge` |
| `reproduced` | a bug the planner did not reproduce |
| `files` | not exactly 1 production file to change |
| `criteria` | more than 4 acceptance criteria |
| `test_edits` | existing tests must change |
| `public_behavior` | visible behaviour changes |
| `risky_paths` | a file starts with an entry of `risky_paths`, or that key is not configured |

A missing or malformed value is a veto. List the paths in the config file, for example `{ "risky_paths": ["src/parser/", "src/simplify"] }`; `[]` means none.

To decide, look only at runs with `vetoes: []`. A miss is a first `challenge` with `pass: false`; count passes that still have findings separately. Switch skipping on only after 30 such runs without a miss (that still allows a miss rate of about 10%). A plan without `skip` is no data.

## Run statistics

    node stats.mjs <repo>...

One tab-separated row per issue in each repo's `.claude/state`: outcome, reviews, failed reviews, stucks, minutes. Under each row, tokens per model from the workflow agent transcripts of the sessions named in its `run` records (under `$CLAUDE_CONFIG_DIR`, else `~/.claude`). An agent counts for an issue only if its own prompt has the line `Issue <id>, step "`; the scout's prompt has none, so it is not counted. `unknown` means the data is missing, not zero. Nothing is written.

## Known limits

- Test protection is per file. Tests inside source files are only checked by Opus.
- An agent with a shell could forge the state file. The gates stop mistakes, not sabotage.

## Development

    node check.mjs
    node --test .claude/skills/bead-state/bead.test.mjs
    node --test stats.test.mjs

Needs Linux `script` (util-linux) to give the reset a terminal. Runs both scripts with a stubbed `agent()` against the real `bead.mjs` and real git, with a fake `bd` and `gh`.

## License

[MIT](LICENSE)
