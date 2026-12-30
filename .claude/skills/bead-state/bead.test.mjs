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

test('a failed challenge sends the plan back, and the revised plan is challenged too', t => {
  const b = startIssue(t)
  assert.equal(step(b, 'plan', PLAN), 'challenge')
  assert.equal(step(b, 'challenge', FAILED_CHALLENGE), 'plan')
  assert.equal(step(b, 'plan', PLAN), 'challenge')
  assert.equal(bead(b.repo, ['show', ID]).challenge.pass, false)
  assert.equal(step(b, 'challenge', { pass: true, findings: [] }), 'tests')
})

test('a second failed challenge stops the run', t => {
  const b = startIssue(t)
  step(b, 'plan', PLAN)
  step(b, 'challenge', FAILED_CHALLENGE)
  step(b, 'plan', PLAN)
  assert.equal(step(b, 'challenge', FAILED_CHALLENGE), 'stop')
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

test('the first tests step is shown the notes of a passing challenge', t => {
  const b = startIssue(t)
  step(b, 'plan', PLAN)
  step(b, 'challenge', { pass: true, findings: [{ problem: 'typed or expanded sides?' }] })
  assert.equal(bead(b.repo, ['show', ID]).challenge.findings[0].problem, 'typed or expanded sides?')
})

test('the planner is shown the detail of a stuck coder', t => {
  const b = startIssue(t)
  toCode(b)
  step(b, 'stuck', { reason: 'tests_wrong', detail: 'test 3 expects the wrong digits' })
  assert.equal(bead(b.repo, ['show', ID]).open_stuck.detail, 'test 3 expects the wrong digits')
})

test('a ready run lists the follow-ups of its reviews', t => {
  const b = startIssue(t)
  toCode(b)
  codeAndDone(b)
  const out = b.call('review', { pass: true, test_diff_ok: true, findings: [], followups: [{ title: 'later', description: 'tidy up' }] })
  assert.equal(out.next, 'ready')
  assert.match(out.report, /^follow-up: later: tidy up$/m)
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

function setConfig(repo, config) {
  mkdirSync(join(repo, '.claude'), { recursive: true })
  writeFileSync(join(repo, '.claude/diplom.json'), JSON.stringify(config))
}

test('the config file supplies the base only for a new issue, and refuses unknown keys', (t) => {
  const repo = makeRepo(t)
  git(repo, 'push', '-q', 'origin', 'HEAD:release')
  const start = () => bead(repo, ['start', ID, 'task=1:x'])
  for (const bad of [{ guidance: 'x' }, { ci: 'no' }, { test: '' }]) {
    setConfig(repo, bad)
    assert.match(start().error, /only "base"/)
  }
  setConfig(repo, { base: 'release' })
  assert.equal(start().error, undefined)
  setConfig(repo, { base: 'master' })
  assert.equal(start().error, undefined)
  assert.equal(bead(repo, ['show', ID]).base_branch, 'release')
})

test('configured test and build commands make up the gate', (t) => {
  const b = startIssue(t)
  const plan = { criteria: ['c'], approach: 'a', test_paths: ['tests'], property_tests: 'none' }
  setConfig(b.repo, { build: 'false', test: 'true # comment' })
  assert.match(b.call('plan', { ...plan, test_command: 'true' }).error, /leave out test_command/)
  assert.match(b.call('plan', plan).error, /gate tests must pass/)
  setConfig(b.repo, { build: 'true # comment', test: 'true # comment' })
  assert.equal(step(b, 'plan', plan), 'challenge')
  assert.deepEqual(bead(b.repo, ['show', ID]).configured, { test: 'true # comment', build: 'true # comment' })
})

const records = (repo, path = `${ID}.jsonl`) => readFileSync(join(repo, '.claude/state', path), 'utf8').trim().split('\n').map(l => JSON.parse(l))
const CLEAR = { recommend: 'no-challenge', reason: 'obvious', files_to_change: ['feature.txt'], edits_existing_tests: false, public_behavior: false, reproduced: true }
// An existing test file and a changelog listed beside one production file must not count.
function recordedSkip(t, skip, { criteria = 1, config = { risky_paths: ['core/'] } } = {}) {
  const b = startIssue(t)
  if (config) setConfig(b.repo, config)
  mkdirSync(join(b.worktree, 'tests'))
  writeFileSync(join(b.worktree, 'tests/old.sh'), 'true\n')
  commit(b.worktree, 'an existing test')
  assert.equal(step(b, 'plan', { ...PLAN, criteria: Array(criteria).fill('c'), skip }), 'challenge')
  return { ...b, skip: records(b.repo).find(r => r.type === 'plan').skip }
}

test('an all-clear recommendation has no veto and the challenge still runs', t => {
  const { skip } = recordedSkip(t, { ...CLEAR, files_to_change: ['feature.txt', 'feature.txt', 'tests/old.sh', 'docs/CHANGELOG.md'] })
  assert.deepEqual(skip.vetoes, [])
  assert.deepEqual(skip.counted_files, ['feature.txt'])
})

for (const [veto, change, options] of [
  ['recommend', { recommend: 'challenge' }],
  ['reproduced', { reproduced: false }],
  ['files', { files_to_change: ['feature.txt', 'other.txt'] }],
  ['criteria', {}, { criteria: 5 }],
  ['test_edits', { edits_existing_tests: true }],
  ['public_behavior', { public_behavior: undefined }],
  ['risky_paths', { files_to_change: ['core/a.js'] }],
  ['risky_paths', {}, { config: null }],
]) test(`veto ${veto}: ${JSON.stringify({ ...change, ...options })}`, t => {
  assert.deepEqual(recordedSkip(t, { ...CLEAR, ...change }, options).skip.vetoes, [veto])
})

test('missing or malformed skip data is vetoed, not refused', t => {
  for (const skip of [undefined, 'no-challenge', { ...CLEAR, reason: 'x'.repeat(3000) }]) {
    assert.ok(recordedSkip(t, skip).skip.vetoes.includes('recommend'))
  }
  assert.deepEqual(recordedSkip(t, { ...CLEAR, files_to_change: ['./core/a.js'] }).skip.vetoes, ['files', 'risky_paths'])
})

test('the challenger sees no recommendation, and only the first plan records one', t => {
  const b = recordedSkip(t, CLEAR)
  assert.equal(bead(b.repo, ['show', ID]).plan.skip, undefined)
  assert.equal(bead(b.repo, ['show', ID, 'plan']).skip, undefined)
  step(b, 'challenge', FAILED_CHALLENGE)
  step(b, 'plan', { ...PLAN, skip: CLEAR })
  assert.equal(records(b.repo).findLast(r => r.type === 'plan').skip, undefined)
})

test('runs record what is needed to judge them afterwards', t => {
  const b = startIssue(t)
  assert.match(b.call('done').error, /not allowed now/)
  toCode(b)
  codeAndDone(b)
  const all = records(b.repo)
  assert.match(all[0].version, /^[0-9a-f]{12}$/)
  assert.deepEqual(all[0].config, {})
  assert.ok(all.find(r => r.type === 'gate').ms >= 0)
  assert.deepEqual(all.findLast(r => r.type === 'done').diff.find(d => d.file === 'feature.txt'), { file: 'feature.txt', added: 1, removed: 0 })
  const log = records(b.repo, `log/${ID}.jsonl`)
  assert.match(log.find(l => l.cmd === 'done' && l.error).error, /not allowed now/)
  assert.ok(log.every(l => l.ms >= 0 && l.cmd))
})
