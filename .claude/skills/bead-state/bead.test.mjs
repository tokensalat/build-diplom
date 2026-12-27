// Drives bead.mjs as a subprocess in a throwaway repository with a local origin, so no bd and no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TOOL = fileURLToPath(new URL('./bead.mjs', import.meta.url))
const ID = 'sum-test'
// Passes while no test file under tests/ fails. A new test file in tests/ is what makes it red.
const TEST_COMMAND = 'for f in tests/*.sh; do [ -e "$f" ] || continue; sh "$f" || exit 1; done'
const PLAN = { criteria: ['feature.txt says done'], test_paths: ['tests/'], test_command: TEST_COMMAND, approach: 'write feature.txt', property_tests: 'none: a shell check' }
const FAILED_CHALLENGE = { pass: false, findings: [{ problem: 'patches the symptom', fix: 'fix the cause' }] }
const SUMMARY = 'feature.txt has the wrong text: the coder left the placeholder'
const FAILED_REVIEW = { pass: false, test_diff_ok: true, summary: SUMMARY, findings: [{ file: 'feature.txt', problem: 'wrong text' }] }

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function identify(dir) {
  git(dir, 'config', 'user.name', 'test')
  git(dir, 'config', 'user.email', 'test@example.invalid')
}

// A clone of a bare origin whose master exists, so origin/HEAD is set as it is for a real project.
function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'bead-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const origin = join(root, 'origin.git'), seed = join(root, 'seed'), repo = join(root, 'repo')
  git(root, 'init', '-q', '--bare', '-b', 'master', origin)
  git(root, 'init', '-q', '-b', 'master', seed)
  identify(seed)
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'seed')
  git(seed, 'push', '-q', origin, 'master')
  git(root, 'clone', '-q', origin, repo)
  identify(repo)
  return repo
}

function bead(repo, args, input) {
  const r = spawnSync('node', [TOOL, ...args], { cwd: repo, input, encoding: 'utf8' })
  return { ...JSON.parse(r.stdout), status: r.status }
}

function startIssue(t) {
  const repo = makeRepo(t)
  const task = 'Make the feature say done'
  const started = bead(repo, ['start', ID, `task=${task.length}:${encodeURIComponent(task)}`])
  const call = (cmd, input) => bead(repo, [cmd, ID, started.run], input === undefined ? undefined : JSON.stringify(input))
  return { call, repo, worktree: started.worktree }
}

// Runs a step that must succeed and returns the next step the tool reports.
function step(b, cmd, input) {
  const s = b.call(cmd, input)
  assert.equal(s.error, undefined, `${cmd}: ${s.error}`)
  return s.next
}

function commit(worktree, message, { empty = false } = {}) {
  git(worktree, 'add', '-A')
  git(worktree, 'commit', '-q', ...(empty ? ['--allow-empty'] : []), '-m', message)
}

function writeFeatureTest(worktree, file = 'feature.sh') {
  mkdirSync(join(worktree, 'tests'), { recursive: true })
  writeFileSync(join(worktree, 'tests', file), 'grep -qx done feature.txt\n')
  commit(worktree, `tests: ${file}`)
}

function writeFeature(worktree) {
  writeFileSync(join(worktree, 'feature.txt'), 'done\n')
  commit(worktree, 'feature')
}

// Plan, a passed challenge, and the failing test the planner records.
function toCode(b) {
  assert.equal(step(b, 'plan', PLAN), 'challenge')
  assert.equal(step(b, 'challenge', { pass: true, findings: [] }), 'tests')
  writeFeatureTest(b.worktree)
  assert.equal(step(b, 'tests', { evidence: 'feature.sh fails: feature.txt is missing' }), 'code')
}

// Two failed reviews in a row: the second one sends the plan back.
function twoFailedReviews(b) {
  toCode(b)
  codeAndDone(b)
  assert.equal(step(b, 'review', FAILED_REVIEW), 'tests')
  assert.equal(step(b, 'tests', { none: 'the finding is a code fix' }), 'code')
  codeAndDone(b, { empty: true })
  assert.equal(step(b, 'review', FAILED_REVIEW), 'plan')
}

// The coder's commit for a review round, then done. A retry commit is empty: nothing new to change.
function codeAndDone(b, { empty = false } = {}) {
  if (empty) commit(b.worktree, 'retry', { empty: true })
  else writeFeature(b.worktree)
  assert.equal(step(b, 'done'), 'review')
}

test('a failed challenge sends the plan back once, and the revised plan goes to tests', t => {
  const b = startIssue(t)
  assert.equal(step(b, 'plan', PLAN), 'challenge')
  assert.equal(step(b, 'challenge', FAILED_CHALLENGE), 'plan')
  assert.equal(step(b, 'plan', PLAN), 'tests')
})

test('a passed challenge goes straight to tests', t => {
  const b = startIssue(t)
  assert.equal(step(b, 'plan', PLAN), 'challenge')
  assert.equal(step(b, 'challenge', { pass: true, findings: [] }), 'tests')
})

test('a failed challenge without a finding is refused and the challenge is still due', t => {
  const b = startIssue(t)
  step(b, 'plan', PLAN)
  assert.match(b.call('challenge', { pass: false, findings: [] }).error, /at least one finding/)
  assert.equal(step(b, 'challenge', { pass: true, findings: [] }), 'tests')
})

test('two failed reviews send the plan back, and the revised plan goes to tests', t => {
  const b = startIssue(t)
  toCode(b)
  codeAndDone(b)
  assert.equal(step(b, 'review', FAILED_REVIEW), 'tests')
  assert.equal(step(b, 'tests', { none: 'the finding is a code fix' }), 'code')
  codeAndDone(b, { empty: true })
  assert.equal(step(b, 'review', FAILED_REVIEW), 'plan')
  assert.equal(step(b, 'plan', PLAN), 'tests')
  writeFeatureTest(b.worktree, 'second.sh')
  assert.equal(step(b, 'tests', { evidence: 'pins the behaviour already there', passes_already: true }), 'code')
})

test('a third failed review stops at review_limit, even after the plan went back', t => {
  const b = startIssue(t)
  toCode(b)
  codeAndDone(b)
  step(b, 'review', FAILED_REVIEW)
  step(b, 'tests', { none: 'the finding is a code fix' })
  codeAndDone(b, { empty: true })
  assert.equal(step(b, 'review', FAILED_REVIEW), 'plan')
  step(b, 'plan', PLAN)
  writeFeatureTest(b.worktree, 'second.sh')
  step(b, 'tests', { evidence: 'pins the behaviour already there', passes_already: true })
  codeAndDone(b, { empty: true })
  const s = b.call('review', FAILED_REVIEW)
  assert.equal(s.next, 'stop')
  assert.equal(s.reason, 'review_limit')
})

test('a failed review without a summary is refused', t => {
  const b = startIssue(t)
  toCode(b)
  codeAndDone(b)
  const withoutSummary = { ...FAILED_REVIEW }
  delete withoutSummary.summary
  assert.match(b.call('review', withoutSummary).error, /summary/)
})

test('a review summary longer than 600 characters is refused', t => {
  const b = startIssue(t)
  toCode(b)
  codeAndDone(b)
  assert.match(b.call('review', { ...FAILED_REVIEW, summary: 'x'.repeat(601) }).error, /600/)
})

test('the open failed review is shown as its summary and findings only', t => {
  const b = startIssue(t)
  toCode(b)
  codeAndDone(b)
  assert.equal(step(b, 'review', FAILED_REVIEW), 'tests')
  const { requested_work } = bead(b.repo, ['show', ID])
  assert.deepEqual(Object.keys(requested_work).sort(), ['findings', 'head', 'summary', 'type'])
  assert.equal(requested_work.summary, SUMMARY)
})

test('other open work is shown without its ts, run and seq', t => {
  const b = startIssue(t)
  toCode(b)
  step(b, 'stuck', { reason: 'the test looks wrong' })
  step(b, 'decision', { action: 'instruct', reason: 'keep the test', change: 'write feature.txt' })
  const { requested_work } = bead(b.repo, ['show', ID])
  assert.deepEqual(Object.keys(requested_work).sort(), ['action', 'change', 'head', 'reason', 'type'])
})

test('an older failed review is shown by its summary and files, the latest in full', t => {
  const b = startIssue(t)
  twoFailedReviews(b)
  const [older, latest] = bead(b.repo, ['show', ID]).earlier_findings
  assert.deepEqual(Object.keys(older).sort(), ['files', 'head', 'summary'])
  assert.equal(older.summary, SUMMARY)
  assert.deepEqual(older.files, ['feature.txt'])
  assert.deepEqual(latest, { head: latest.head, findings: FAILED_REVIEW.findings })
})

test('an older review without a summary is shown by its problems cut to 150 characters', t => {
  const b = startIssue(t)
  twoFailedReviews(b)
  const file = join(b.repo, '.claude/state', `${ID}.jsonl`)
  const legacy = readFileSync(file, 'utf8').trim().split('\n').map(line => {
    const r = JSON.parse(line)
    if (r.type === 'review') {
      delete r.summary
      r.findings = r.findings.map(f => ({ ...f, problem: 'x'.repeat(200) }))
    }
    return JSON.stringify(r)
  })
  writeFileSync(file, legacy.join('\n') + '\n')
  const [older] = bead(b.repo, ['show', ID]).earlier_findings
  assert.deepEqual(older.summary, ['x'.repeat(150)])
})

test('a challenge is shown the plan, which holds the probe', t => {
  const b = startIssue(t)
  const probe = { build_base: 'HEAD', command: 'true', timeout_seconds: 5 }
  step(b, 'plan', { ...PLAN, probe })
  const out = bead(b.repo, ['show', ID])
  assert.deepEqual(out.plan.probe, probe)
  assert.equal(out.probe, undefined)
})

test('a replanned step is shown the previous plan without its property tests', t => {
  const b = startIssue(t)
  const probe = { build_base: 'HEAD', command: 'true', timeout_seconds: 5 }
  step(b, 'plan', { ...PLAN, probe })
  step(b, 'challenge', FAILED_CHALLENGE)
  const { previous_plan } = bead(b.repo, ['show', ID])
  assert.deepEqual(Object.keys(previous_plan).sort(), ['approach', 'criteria', 'probe', 'test_command', 'test_paths'])
})

test('the review step shows no last_reviewed before any review', t => {
  const b = startIssue(t)
  toCode(b)
  codeAndDone(b)
  const out = bead(b.repo, ['show', ID])
  assert.equal(out.last_reviewed, undefined)
})

test('the review step after a failed review shows the reviewed head as last_reviewed', t => {
  const b = startIssue(t)
  toCode(b)
  codeAndDone(b)
  const reviewed = git(b.worktree, 'rev-parse', 'HEAD').trim()
  assert.equal(step(b, 'review', FAILED_REVIEW), 'tests')
  assert.equal(step(b, 'tests', { none: 'the finding is a code fix' }), 'code')
  codeAndDone(b, { empty: true })
  assert.equal(bead(b.repo, ['show', ID]).last_reviewed, reviewed)
})

test('the review step shows no last_reviewed when the reviewed head is no longer an ancestor of HEAD', t => {
  const b = startIssue(t)
  toCode(b)
  codeAndDone(b)
  assert.equal(step(b, 'review', FAILED_REVIEW), 'tests')
  assert.equal(step(b, 'tests', { none: 'the finding is a code fix' }), 'code')
  commit(b.worktree, 'retry', { empty: true })
  git(b.worktree, 'reset', '-q', '--soft', 'HEAD~2')
  commit(b.worktree, 'feature, reworded')
  assert.equal(step(b, 'done'), 'review')
  const out = bead(b.repo, ['show', ID])
  assert.equal(out.last_reviewed, undefined)
})

test('a tests step naming its own test_command makes the new test file count, and the refusal says why', t => {
  const b = startIssue(t)
  step(b, 'plan', { ...PLAN, test_command: 'true' })
  step(b, 'challenge', { pass: true, findings: [] })
  writeFeatureTest(b.worktree)
  const refused = b.call('tests', { evidence: 'feature.sh fails: feature.txt is missing' })
  assert.match(refused.error, /or test_command does not run them/)
  assert.equal(step(b, 'tests', { evidence: 'feature.sh fails: feature.txt is missing', test_command: TEST_COMMAND }), 'code')
  assert.equal(bead(b.repo, ['show', ID]).plan.test_command, TEST_COMMAND)
})

test('the gate runs the test_command of the latest tests step', t => {
  const b = startIssue(t)
  step(b, 'plan', { ...PLAN, test_command: 'true' })
  step(b, 'challenge', { pass: true, findings: [] })
  writeFeatureTest(b.worktree)
  assert.equal(step(b, 'tests', { evidence: 'feature.sh fails: feature.txt is missing', test_command: TEST_COMMAND }), 'code')
  codeAndDone(b)
  assert.deepEqual(Object.values(bead(b.repo, ['show', ID, 'gates'])).map(g => g.command).filter(Boolean), ['true', TEST_COMMAND])
})

test('a tests step with an empty test_command is refused', t => {
  const b = startIssue(t)
  step(b, 'plan', PLAN)
  step(b, 'challenge', { pass: true, findings: [] })
  writeFeatureTest(b.worktree)
  assert.match(b.call('tests', { evidence: 'feature.sh fails', test_command: ' ' }).error, /test_command/)
})

test('a recorded base branch is what the tests gate measures against', (t) => {
  const repo = makeRepo(t)
  git(repo, 'switch', '-q', '-c', 'release/1')
  writeFileSync(join(repo, 'release.txt'), 'not on master\n')
  commit(repo, 'release work')
  git(repo, 'push', '-q', 'origin', 'release/1')
  git(repo, 'switch', '-q', 'master')
  const task = 'Make the feature say done'
  const started = bead(repo, ['start', ID, 'base=release/1', `task=${task.length}:${encodeURIComponent(task)}`])
  const call = (cmd, input) => bead(repo, [cmd, ID, started.run], input === undefined ? undefined : JSON.stringify(input))
  const b = { call, repo, worktree: started.worktree }
  assert.equal(git(b.worktree, 'log', '-1', '--format=%s').trim(), 'release work')
  toCode(b)
  assert.match(bead(repo, ['start', ID, 'base=master']).error, /already has a worktree based on release/)
})
