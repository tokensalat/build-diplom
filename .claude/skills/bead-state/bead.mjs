#!/usr/bin/env node
// State machine and gates for /jodel and /jodel-merge. Workflow scripts cannot touch the
// filesystem, so every agent goes through this file; it alone appends to the state JSONL.
//   node bead.mjs <command> <issue> [run]     (JSON input on stdin where a command takes it)
// Installed once under ~/.claude; the repository is the one of the current directory.
// `next` is derived from the JSONL plus git, so limits are per issue and a rerun resumes.
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { isatty } from 'node:tty'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { guides } from '../coding-rules/guides.mjs'

const MAX_REVIEWS = 3, MAX_LATER_REVIEWS = 2, MAX_TEST_REQUESTS = 2, MAX_FAILED_CHALLENGES = 1
const CHANGELOG = '[Cc][Hh][Aa][Nn][Gg][Ee][Ll][Oo][Gg]*'
// Size caps in JSON characters, so that what agents read back stays short.
const MAX_MAP = 4000, MAX_PROBE = 1000, MAX_CHANGES = 2000, MAX_SKIP = 2000
// Above these, a recommended skip of the plan challenge is vetoed. Guesses; the raw values are recorded to tune them.
const SKIP_MAX_FILES = 1, SKIP_MAX_CRITERIA = 4

const [cmd, id, token, ...extra] = process.argv.slice(2)
let failure
const refuse = msg => { failure = msg; console.log(JSON.stringify({ error: msg })); process.exit(1) }
if (!id || id.length > 64 || !/^[A-Za-z0-9]+(?:(?:[-_]+|\.)[A-Za-z0-9]+)*$/.test(id)) refuse('invalid issue id')

const sh = (bin, args, { cwd = MAIN, ok = [0], input } = {}) => {
  const r = spawnSync(bin, args, { cwd, input, encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, GIT_EDITOR: 'true' } })
  if (r.error) refuse(`${bin}: ${r.error.message}`)
  if (!ok.includes(r.status)) refuse(`${bin} ${args.slice(0, 3).join(' ')} failed: ${(r.stderr || r.stdout).slice(-2000)}`)
  return ok.length > 1 ? r : r.stdout.trim()
}
var MAIN = process.cwd() // var: sh() reads it while it is being resolved
MAIN = dirname(sh('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']))
const FILE = join(MAIN, '.claude/state', `${id}.jsonl`)
// The issue's recorded base branch, else origin/master when there is one, else the default branch of origin.
const recordedBase = () => existsSync(FILE) ? read().find(r => r.type === 'base')?.branch : undefined
let BASE = recordedBase() ?? (sh('git', ['rev-parse', '-q', '--verify', 'refs/remotes/origin/master'], { ok: [0, 1] }).status === 0 ? 'master'
  : sh('git', ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], { ok: [0, 1] }).stdout.trim().slice('origin/'.length))
if (!BASE) refuse('no origin/master and no default branch known; run: git remote set-head origin -a')
const ISSUE_FILE = join(MAIN, '.claude/state', `${id}.issue.txt`) // for the scout, which cannot run bd
const WT = join(MAIN, '.claude/worktrees', `bead-${id}`)
const BRANCH = `bead/${id}`
const git = (...a) => sh('git', a, { cwd: WT })
const input = () => { try { return JSON.parse(readFileSync(0, 'utf8')) } catch (e) { refuse(`stdin is not valid JSON: ${e.message}`) } }
// For a step whose input is optional: a terminal or empty stdin means none.
const optionalInput = () => {
  try { const text = isatty(0) ? '' : readFileSync(0, 'utf8'); return text.trim() ? JSON.parse(text) : {} } catch (e) { refuse(`stdin is not valid JSON: ${e.message}`) }
}

// ---- state file ---------------------------------------------------------------------
function read() {
  return !existsSync(FILE) ? [] : readFileSync(FILE, 'utf8').split('\n').filter(Boolean).map((l, i) => {
    try { return JSON.parse(l) } catch { refuse(`${FILE} line ${i + 1} is corrupt; repair it by hand`) }
  })
}
const last = (recs, ...types) => recs.findLast(r => types.includes(r.type))
let run = token
// Every call with its duration and refusal, to judge runs afterwards. Kept apart from the state file, whose
// records decide the next step. Losing a line must never fail a command.
const STARTED = Date.now()
process.on('exit', code => {
  try {
    if (!existsSync(FILE)) return
    const log = join(MAIN, '.claude/state/log', `${id}.jsonl`)
    mkdirSync(dirname(log), { recursive: true })
    appendFileSync(log, JSON.stringify({ ts: new Date().toISOString(), cmd, ...(cmd === 'show' ? { section: token } : /^[0-9a-f]{8}$/.test(run) && { run }),
      ms: Date.now() - STARTED, ...(code && { error: String(failure ?? `exit ${code}`).slice(0, 500) }) }) + '\n')
  } catch {}
})
// A forgotten run id is the caller's mistake, not a newer run: it must not read as "stop".
function fence(recs) {
  if (!run) refuse(`run id missing; run it again as: ${cmd} ${id} <run>`)
  if (last(recs, 'run')?.run !== run) refuse('this run was superseded by a newer one; stop')
}
function append(type, data = {}) {
  const recs = read()
  // One writer at a time: only the newest run may write. An older run is fenced off here.
  if (type !== 'run') fence(recs)
  appendFileSync(FILE, JSON.stringify({ ...data, seq: recs.length + 1, ts: new Date().toISOString(), run, type }) + '\n')
}

// ---- git facts ----------------------------------------------------------------------
const head = () => git('rev-parse', 'HEAD')
const names = out => out.split('\0').filter(Boolean)
const tip = ref => sh('git', ['rev-parse', '-q', '--verify', ref], { ok: [0, 1] }).stdout.trim()
const isAncestor = (a, b) => sh('git', ['merge-base', '--is-ancestor', a, b], { ok: [0, 1] }).status === 0
// Work starts from, and merges into, the local base branch when it is ahead of origin: a merge is not pushed
// unless asked, and the next issue must still build on it.
function baseRef() {
  const local = `refs/heads/${BASE}`, remote = `refs/remotes/origin/${BASE}`
  if (!tip(local)) return remote
  if (!tip(remote) || isAncestor(remote, local)) return local
  if (isAncestor(local, remote)) return remote
  refuse(`local ${BASE} and origin/${BASE} have diverged; bring ${BASE} up to date first`)
}
const fetchBase = () => sh('git', ['fetch', '-q', 'origin', BASE])
const forkPoint = () => git('merge-base', 'HEAD', baseRef())
const rebasing = () => ['rebase-merge', 'rebase-apply'].some(d => existsSync(git('rev-parse', '--path-format=absolute', '--git-path', d)))
const requireClean = () => { const s = git('status', '--porcelain'); if (s) refuse(`worktree is not clean; commit your change or delete stray files:\n${s}`) }
// The tree a purely mechanical move of `commit` from oldBase to the current base would give.
const movedTree = (commit, oldBase) => sh('git', ['merge-tree', '--write-tree', `--merge-base=${oldBase}`, commit, forkPoint()], { cwd: WT, ok: [0, 1] }).stdout.split('\n')[0]
// Test files whose content is not what the planner committed.
// ponytail: per file. Tests living inside source files are invisible here; only Opus sees those.
function unapproved(recs) {
  const t = last(recs, 'tests'), p = last(recs, 'plan')
  return names(git('diff', '--no-renames', '--name-only', '-z', movedTree(t.commit, t.base), 'HEAD', '--', ...p.test_paths))
}
// The latest tests step may name its own command, so that the new test files it adds are run too.
// A configured "test" replaces whatever the records name.
const testCommand = recs => config().test ?? recs.findLast(r => (r.type === 'plan' || r.type === 'tests') && r.test_command)?.test_command
function suite(recs, command = testCommand(recs)) {
  const { build } = config()
  if (build) command = `(${build}\n) && (${command}\n)` // on separate lines, so a trailing comment ends there
  const r = spawnSync('bash', ['-c', command], { cwd: WT, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 3_600_000 })
  return { green: r.status === 0, tail: `$ ${command}\nexit ${r.status}\n${(r.stdout + r.stderr).slice(-4000)}` }
}
// A green run is recorded for its HEAD, so the reviewer need not run the suite again there. A red run
// is repeated once; a green repeat is recorded with the failed run's tail, so the reviewer sees the flake.
const FLAKY_TAIL = 1000
function gatedSuite(recs) {
  const t0 = Date.now(), first = suite(recs), s = first.green ? first : suite(recs)
  if (s.green) append('gate', { head: head(), command: testCommand(recs), ms: Date.now() - t0, ...(!first.green && { flaky: first.tail.slice(-FLAKY_TAIL) }) })
  return s
}

// Installs what git does not carry into a worktree, such as dependencies. Returns the output only if it failed.
function runSetup() {
  const { setup } = config()
  if (!setup) return
  const t0 = Date.now(), r = spawnSync('bash', ['-c', setup], { cwd: WT, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 3_600_000 })
  if (r.status !== 0) return `$ ${setup}\nexit ${r.status}\n${(r.stdout + r.stderr).slice(-2000)}`
  append('setup', { command: setup, ms: Date.now() - t0 })
}

// ---- derived state ------------------------------------------------------------------
const stop = reason => ({ next: 'stop', reason })
// Limits count from the last human reset; everything else still sees the whole history.
function used(recs) {
  const from = recs.findLastIndex(r => r.type === 'reset') + 1, passed = recs.findIndex(r => r.type === 'review' && r.pass)
  const later = i => passed >= 0 && i > passed
  const n = f => recs.filter((r, i) => i >= from && f(r, i)).length
  return {
    reviews: n((r, i) => r.type === 'review' && !later(i)),
    later_reviews: n((r, i) => r.type === 'review' && later(i)), // after the first pass: conflicts and breakage from a rebase
    test_requests: n(r => r.type === 'request' || r.type === 'stuck'), // a stuck coder is a test-change request; legacy requests count too
  }
}
const failedSinceReset = recs => recs.slice(recs.findLastIndex(r => r.type === 'reset') + 1).filter(r => r.type === 'review' && !r.pass && !docsOnly(r)).length
const recordedHead = recs => last(recs, 'done', 'rebase')?.head
// The head of the latest review, while it is still on this branch: a rebase leaves it behind.
const lastReviewed = recs => { const h = last(recs, 'review')?.head; return h && isAncestor(h, head()) ? h : undefined }
function reviewedHead(recs) {
  let h
  for (const r of recs) {
    if (r.type === 'review' && r.pass) h = r.head
    if (r.type === 'rebase' && r.carried && r.from === h) h = r.head
  }
  return h
}
// A test round is open work that the planner answers with tests before the coder starts: a failed review,
// or a planner decision that changes a test. Its tests are judged against the commit the work was asked for.
const TEST_ROUND = t => (t?.type === 'review' && !docsOnly(t)) || (t?.type === 'decision' && t.action === 'tests')
// A failed review whose every finding is in a changelog, readme or docs page. No test can answer it and it
// says nothing against the design: the coder gets it directly, and it does not count towards a replan.
const DOC = /(^|\/)(CHANGELOG|README)(\.(md|mdx|rst|adoc|txt))?$|^docs\/.*\.(md|mdx|rst|adoc)$/i
const docsOnly = r => r.findings.length > 0 && r.findings.every(f => DOC.test(f.file ?? ''))
// The record that currently asks for a code change, if any.
function todo(recs) {
  let t
  for (const r of recs) {
    if (r.type === 'tests') { if (!TEST_ROUND(t)) t = r }
    else if (r.type === 'decision' && ['tests', 'instruct'].includes(r.action)) t = r
    else if ((r.type === 'review' && !r.pass) || (r.type === 'rebase' && r.problems.length) ) t = r
    if (r.type === 'done') t = null
  }
  return t
}
// A coder that is stuck, or a legacy request, waits for the planner's decision.
const pendingStuck = recs => {
  const p = recs.findLast(r => ['request', 'stuck', 'decision'].includes(r.type))
  return ['request', 'stuck'].includes(p?.type) ? p : undefined
}
// The commit the requested work starts from: the tests the planner wrote for it, else the record itself.
const startOf = (recs, t) => (t && recs.slice(recs.indexOf(t) + 1).findLast(r => r.type === 'tests')?.commit) ?? t?.commit ?? t?.head
// Before the tests: a plan and a challenge of it. A failed challenge sends the plan back, and the revised
// plan is challenged too; when that fails as well, the run stops.
function beforeTests(recs) {
  const plan = last(recs, 'plan'), challenge = last(recs, 'challenge')
  if (!plan) return { next: 'plan' }
  if (!challenge) return { next: 'challenge' }
  if (challenge.pass) return { next: 'tests' }
  if (recs.indexOf(plan) > recs.indexOf(challenge)) return { next: 'challenge' }
  const failed = recs.slice(recs.findLastIndex(r => r.type === 'reset') + 1).filter(r => r.type === 'challenge' && !r.pass).length
  return failed > MAX_FAILED_CHALLENGES ? stop('challenge_limit') : { next: 'plan' }
}
function next(recs) {
  const end = recs.at(-1)
  if (last(recs, 'merged')) return { next: 'merged' }
  if (end?.type === 'stop') return stop(end.reason)
  if (!last(recs, 'tests')) return beforeTests(recs)
  const u = used(recs)
  if (u.test_requests > MAX_TEST_REQUESTS) return stop('test_change_limit')
  if (pendingStuck(recs)) return { next: 'decide' }
  if (rebasing()) return { next: 'rebase' }
  const t = todo(recs), h = head(), passed = recs.some(r => r.type === 'review' && r.pass)
  const spent = passed ? u.later_reviews >= MAX_LATER_REVIEWS && 'later_review_limit' : u.reviews >= MAX_REVIEWS && 'review_limit'
  if (t?.type === 'review' && spent) return stop(spent)
  // Two failed reviews before the first pass mean the approach is wrong: plan again rather than patch it.
  if (t?.type === 'review' && !docsOnly(t) && !passed && failedSinceReset(recs) >= 2 && recs.findLastIndex(r => r.type === 'plan') < recs.indexOf(t)) return { next: 'plan' }
  if (TEST_ROUND(t) && !recs.slice(recs.indexOf(t) + 1).some(r => r.type === 'tests')) return { next: 'tests' }
  if (t || h !== recordedHead(recs)) return { next: 'code' }
  if (!isAncestor(baseRef(), h)) return { next: 'rebase' }
  if (reviewedHead(recs) !== h) return spent ? stop(spent) : { next: 'review' }
  return { next: 'ready' }
}
function mergeNext(recs) {
  if (last(recs, 'finished')) return { next: 'recommend' }
  if (recs.at(-1).type === 'stop') return stop(recs.at(-1).reason)
  return { next: last(recs, 'merged') ? 'finish' : 'merge' }
}
// From plans and reviews; a replan or a later review may name the same one again.
const followups = recs => [...new Map(recs.flatMap(r => r.followups ?? []).map(f => [f.title, f])).values()]

function summary() {
  const recs = read(), merge = last(recs, 'run')?.workflow === 'merge', merged = last(recs, 'merged')
  const n = merge ? mergeNext(recs) : next(recs)
  const s = { tool: fileURLToPath(import.meta.url), run, seq: recs.length, ...n, repo: MAIN, worktree: WT, state_file: FILE, ...used(recs) }
  if (merged?.commit) Object.assign(s, { commit: merged.commit, base: merged.into })
  if (taskOf(recs)) s.adhoc = true
  if (n.next === 'plan' && !last(recs, 'plan')) s.issue_file = ISSUE_FILE
  if (['stop', 'ready', 'recommend'].includes(n.next)) s.report = report(recs)
  return s
}
function report(recs) {
  const out = [], st = recs.findLast(r => ['stuck', 'request'].includes(r.type)), rev = last(recs, 'review')
  for (const c of last(recs, 'plan')?.criteria ?? []) out.push(`criterion: ${c}`)
  if (recs.at(-1).type === 'stop' && recs.at(-1).detail) out.push(`detail: ${recs.at(-1).detail}`)
  if (rev && !rev.pass) for (const f of rev.findings) out.push(`last failed review: ${f.file ?? '-'}: ${f.problem}`)
  // Every failed round, so that findings which contradict each other can be seen side by side.
  if (last(recs, 'challenge')?.pass === false && !last(recs, 'tests')) recs.filter(r => r.type === 'challenge' && !r.pass)
    .forEach((c, i) => { for (const f of c.findings) out.push(`failed challenge ${i + 1}: ${f.problem.slice(0, 600)}`) })
  if (st) out.push(`last stuck: ${st.reason}${pendingStuck(recs) ? ' (undecided)' : ''}`)
  for (const r of recs) if (r.type === 'reset') out.push(`limits reset by hand: ${r.ts} after ${r.limit}`)
  if (last(recs, 'finished')) for (const r of recs) if (r.type === 'followup') out.push(`follow-up filed: ${r.bead}: ${r.title}`)
  if (last(recs, 'finished') && taskOf(recs)) for (const f of followups(recs)) out.push(`follow-up, not filed: ${f.title}: ${f.description}`)
  // With --pr nobody runs /jodel-merge, which would file these, so a ready run lists them.
  if (next(recs).next === 'ready') for (const f of followups(recs)) out.push(`follow-up: ${f.title}: ${f.description}`)
  return out.join('\n').slice(0, 6000)
}

// The issue's title as one line, for a commit or a pull request.
const titleOf = recs => { const task = taskOf(recs); return task ? task.split('\n')[0].slice(0, 70) : issue().title }
const quote = s => `'${s.replaceAll("'", `'\\''`)}'` // one shell word

// ---- commands -----------------------------------------------------------------------
const guard = want => {
  const recs = read()
  fence(recs)
  const n = (last(recs, 'run').workflow === 'merge' ? mergeNext : next)(recs)
  if (n.next !== want) refuse(`"${cmd}" is not allowed now; next is ${n.next} ${n.reason ?? ''}`)
  return recs
}
const need = (cond, msg) => { if (!cond) refuse(msg) }
const str = v => typeof v === 'string' && v.trim() !== ''
function begin(workflow, options = {}) {
  // Ignore our two folders in this clone only, so no repository needs a .gitignore change.
  for (const p of ['.claude/state/', '.claude/worktrees/']) if (sh('git', ['check-ignore', '-q', `${p}x`], { ok: [0, 1] }).status !== 0) {
    const info = join(sh('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'info')
    mkdirSync(info, { recursive: true })
    appendFileSync(join(info, 'exclude'), `\n/${p}\n`)
  }
  run = randomBytes(4).toString('hex')
  mkdirSync(dirname(FILE), { recursive: true })
  append('run', { workflow, ...options, session: process.env.CLAUDE_CODE_SESSION_ID, version: version(), config: config() })
}
// One hash over the installed workflow, so that runs before and after a change to it can be told apart.
function version() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../..'), hash = createHash('sha256')
  for (const f of ['skills/bead-state/bead.mjs', 'skills/bead-state/SKILL.md', 'skills/bead-coding/SKILL.md', 'skills/bead-shipping/SKILL.md',
    'skills/coding-rules/SKILL.md', 'skills/coding-rules/ts.md', 'skills/coding-rules/guides.mjs', 'agents/guided-coder.md',
    'skills/jodel/SKILL.md', 'workflows/jodel-run.js', 'workflows/jodel-merge.js', 'agents/bead-planner.md', 'agents/bead-coder.md', 'agents/bead-reviewer.md', 'agents/bead-pr.md', 'agents/scout.md']) {
    if (existsSync(join(root, f))) hash.update(f).update(readFileSync(join(root, f)))
  }
  return hash.digest('hex').slice(0, 12)
}
const issue = () => { const j = JSON.parse(sh('bd', ['show', id, '--json'])); return Array.isArray(j) ? j[0] : j }
// Set when the work is a typed instruction instead of a bead; bd is then never called.
const taskOf = recs => last(recs, 'task')?.text

// Optional standing settings of this repository, so they need not be typed on every run. Read from the
// main checkout, so a branch under work cannot change them.
function config() {
  const file = join(MAIN, '.claude/diplom.json')
  if (!existsSync(file)) return {}
  let c
  try { c = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { refuse(`${file} is not valid JSON: ${e.message}`) }
  need(c && typeof c === 'object' && !Array.isArray(c) && Object.entries(c).every(([k, v]) => k === 'risky_paths' ? Array.isArray(v) && v.every(repoPath) : ['base', 'setup', 'test', 'build'].includes(k) && str(v)),
    `${file}: only "base", "setup", "test", "build" (texts) and "risky_paths" (a list of paths inside the repository) are allowed`)
  return c
}

// A path as git prints it, relative to the repository root, so that a prefix comparison means something.
const repoPath = p => str(p) && !p.includes('\\') && !p.replace(/\/$/, '').split('/').some(s => ['', '.', '..'].includes(s))
// The planner's recommendation on skipping the plan challenge, with the vetoes against it. Record-only:
// nothing reads this to decide a step. A missing or malformed value counts as a veto.
function skipRecord(plan, raw) {
  const fits = raw && typeof raw === 'object' && JSON.stringify(raw).length <= MAX_SKIP
  const s = fits ? pick(raw, ['recommend', 'reason', 'files_to_change', 'edits_existing_tests', 'public_behavior', 'reproduced']) : {}
  const listed = Array.isArray(s.files_to_change) && s.files_to_change.every(repoPath) ? [...new Set(s.files_to_change)] : []
  const tests = new Set(names(git('ls-files', '-z', '--', ...plan.test_paths)))
  const files = listed.filter(f => !tests.has(f) && !new RegExp(`(^|/)${CHANGELOG}[^/]*$`).test(f))
  const risky = config().risky_paths, matches = files.filter(f => risky?.some(p => f.startsWith(p)))
  const vetoes = Object.entries({
    recommend: s.recommend !== 'no-challenge',
    reproduced: s.reproduced !== true && s.reproduced !== 'not_a_bug',
    files: !files.length || files.length > SKIP_MAX_FILES,
    criteria: plan.criteria.length > SKIP_MAX_CRITERIA,
    test_edits: s.edits_existing_tests !== false,
    public_behavior: s.public_behavior !== false,
    risky_paths: !risky || !files.length || matches.length > 0,
  }).filter(([, hit]) => hit).map(([name]) => name)
  return { ...s, criteria_count: plan.criteria.length, counted_files: files, risky_paths: risky ?? null, risky_matches: matches, vetoes }
}

// merge=union drops the blank line where two new entries meet, which format checks reject. Puts it back before
// each heading that touches text in the result but in neither side. Returns what the commit hook said if it refused.
function spaceChangelogs(from) {
  const files = names(git('diff', '--no-renames', '--name-only', '-z', forkPoint(), 'HEAD', '--', `:(glob)**/${CHANGELOG}`))
  const fixed = files.filter(file => {
    if (!existsSync(join(WT, file))) return false
    const sides = [from, forkPoint()].map(c => sh('git', ['show', `${c}:${file}`], { cwd: WT, ok: [0, 128] }).stdout)
    const text = readFileSync(join(WT, file), 'utf8'), lines = text.split('\n')
    const out = lines.flatMap((line, i) => {
      const prev = lines[i - 1]
      return /^#{1,6} /.test(line) && prev?.trim() && !sides.some(s => s.includes(`${prev}\n${line}`)) ? [prev.endsWith('\r') ? '\r' : '', line] : [line]
    }).join('\n')
    if (out !== text) writeFileSync(join(WT, file), out)
    return out !== text
  })
  if (!fixed.length) return
  const r = sh('git', ['commit', '-q', '--amend', '--no-edit', '--', ...fixed], { cwd: WT, ok: [0, 1] })
  if (r.status) return (r.stdout + r.stderr).slice(-1500)
}

// Rebases the branch on the base, or continues a stopped rebase, and records the result.
// Changelog conflicts keep both sides mechanically.
function rebaseOnto(recs) {
  const going = rebasing()
  if (!going) requireClean()
  const attrs = join(tmpdir(), `bead-${id}-${run}.attributes`)
  writeFileSync(attrs, `${CHANGELOG} merge=union\n`)
  const r = sh('git', ['-c', `core.attributesFile=${attrs}`, 'rebase', ...(going ? ['--continue'] : [baseRef()])], { cwd: WT, ok: [0, 1] })
  rmSync(attrs)
  if (rebasing()) return { conflicts: git('diff', '--name-only', '--diff-filter=U'), output: (r.stdout + r.stderr).slice(-1500) }
  need(r.status === 0, `rebase failed: ${r.stderr}`)
  const from = recordedHead(recs), oldBase = git('merge-base', from, baseRef())
  const refused = spaceChangelogs(from)
  // The review carries over only if the result is what git merges on its own, changelogs aside.
  const other = names(git('diff', '--no-renames', '--name-only', '-z', movedTree(from, oldBase), 'HEAD', '--', '.', `:(exclude,glob)**/${CHANGELOG}`))
  const failed = runSetup() // the new base may bring other dependencies
  const s = gatedSuite(recs), bad = unapproved(recs), problems = []
  if (failed) problems.push(`the setup command failed after the rebase:\n${failed}`)
  if (!s.green) problems.push(`the gate tests are red after the rebase:\n${s.tail}`)
  if (refused) problems.push(`the commit hook refused the blank lines restored in the changelog; commit them with the fix:\n${refused}`)
  if (bad.length) problems.push(`test files differ from the approved ones after the rebase: ${bad}`)
  const carried = !other.length && !problems.length
  append('rebase', { from, head: head(), carried, problems })
  return { carried, problems }
}

const commands = {
  // Optional arguments: base=<branch on origin>, and guidance= or task=<length>:<percent-encoded text>.
  // Those alphabets mean nothing to a shell.
  start() {
    const recs = read(), merged = last(recs, 'merged')
    let guidance, base, task = taskOf(recs)
    const args = [token, ...extra].filter(Boolean), standing = config().base
    // The configured base counts only for a new issue; --base wins over it.
    if (standing && !args.some(a => a.startsWith('base=')) && !recordedBase() && !recs.some(r => r.type === 'worktree')) args.unshift(`base=${standing}`)
    for (const arg of args) {
      if (arg.startsWith('base=')) {
        base = arg.slice(5)
        need(/^[A-Za-z0-9_][A-Za-z0-9._\/-]*$/.test(base), 'invalid base branch name')
        // The work starts from one base; moving it later would put foreign commits into the diff.
        need(!recs.some(r => r.type === 'worktree') || base === BASE, `this issue already has a worktree based on ${BASE}`)
        sh('git', ['fetch', '-q', 'origin', base])
        BASE = base
        continue
      }
      const m = /^(guidance|task)=(\d+):([A-Za-z0-9%._-]+)$/.exec(arg)
      let text
      try { text = decodeURIComponent(m[3]) } catch {}
      need(text?.length === +m?.[2], 'the text argument was not copied exactly; run the given command unchanged')
      if (m[1] === 'guidance') guidance = text
      else { need(!task || task === text, 'another instruction already uses this id'); task = text }
    }
    need(merged || task || issue().status !== 'closed', 'the issue is already closed')
    const branch = sh('git', ['rev-parse', '-q', '--verify', `refs/heads/${BRANCH}`], { ok: [0, 1] }).status === 0
    need(recs.some(r => r.type === 'worktree') || !(branch || existsSync(WT)), `${BRANCH} or ${WT} exists without state; remove it or restore the state file`)
    begin('bead')
    if (merged) return
    if (existsSync(WT)) fetchBase()
    if (base && !recordedBase()) append('base', { branch: base })
    if (task && !taskOf(recs)) append('task', { text: task })
    if (guidance && guidance !== last(recs, 'guidance')?.text) append('guidance', { text: guidance })
    if (!last(recs, 'plan')) writeFileSync(ISSUE_FILE, (task ?? sh('bd', ['show', id])) + '\n')
    sh('git', ['worktree', 'prune'])
    const created = !existsSync(WT)
    if (created) {
      fetchBase()
      append('worktree', { path: WT, branch: BRANCH }) // before creating it, so a crash in between can resume
      sh('git', ['worktree', 'add', '-q', ...(branch ? [WT, BRANCH] : ['--no-track', '-b', BRANCH, WT, baseRef()])])
    }
    // Once per worktree. A failed setup is tried again on the next run, as long as no work is recorded.
    const now = read(), isSetUp = now.findLastIndex(r => r.type === 'setup') > now.findLastIndex(r => r.type === 'worktree')
    if (created || (!isSetUp && !last(now, 'plan'))) {
      const failed = runSetup()
      need(!failed, `the setup command failed:\n${failed}`)
    }
  },
  plan() {
    const recs = guard('plan'), p = input()
    need(Array.isArray(p.criteria) && p.criteria.length && p.criteria.every(str), 'criteria: non-empty list of strings')
    need(Array.isArray(p.test_paths) && p.test_paths.length && p.test_paths.every(str), 'test_paths: non-empty list of git pathspecs')
    const { test } = config()
    need(!test || p.test_command === undefined, 'leave out test_command: .claude/diplom.json sets it')
    need((test || str(p.test_command)) && str(p.approach) && str(p.property_tests), 'test_command, approach and property_tests are required strings')
    need(p.map === undefined || (mapOk(p.map) && JSON.stringify(p.map).length <= MAX_MAP), `map: a list of {file, lines?, functions?} where file and lines are texts and functions is a text or a list of texts, at most ${MAX_MAP} characters as JSON`)
    need(p.probe === undefined || (probeOk(p.probe) && JSON.stringify(p.probe).length <= MAX_PROBE), `probe: {build_base, command, timeout_seconds: 1 to 60}, at most ${MAX_PROBE} characters as JSON`)
    need(p.followups === undefined || (Array.isArray(p.followups) && p.followups.every(f => str(f?.title) && str(f?.description))), 'followups: a list of {title, description}')
    requireClean()
    const s = gatedSuite([{ ...p, type: 'plan' }])
    need(s.green, `the gate tests must pass before any change, or "tests fail first" proves nothing:\n${s.tail}`)
    // Only the first plan is challenged, so only that one says whether the challenge could have been skipped.
    append('plan', { ...pick(p, ['criteria', 'approach', 'test_command', 'test_paths', 'property_tests', 'map', 'probe', 'followups']),
      ...(!last(recs, 'plan') && { skip: skipRecord(p, p.skip) }), notes: [] })
  },
  challenge() {
    guard('challenge'); const c = input()
    need(typeof c.pass === 'boolean' && Array.isArray(c.findings), 'pass and findings are required')
    need(c.findings.every(f => str(f?.problem) && (f.fix === undefined || str(f.fix))), 'every finding needs a problem; fix is optional text')
    need(c.pass || c.findings.length, 'a failed challenge needs at least one finding')
    append('challenge', { pass: c.pass, findings: c.findings })
  },
  tests() {
    const recs = guard('tests'), t = input(), p = last(recs, 'plan'), open = todo(recs), testRound = TEST_ROUND(open)
    requireClean()
    const base = forkPoint(), commit = head(), from = testRound ? open.head : base
    const all = names(git('diff', '--no-renames', '--name-only', '-z', from, commit))
    const tests = names(git('diff', '--no-renames', '--name-only', '-z', from, commit, '--', ...p.test_paths))
    need(all.length === tests.length, `only test files may change in this step; also changed: ${all.filter(f => !tests.includes(f))}`)
    if (t.none !== undefined) {
      need(open?.type === 'review' && str(t.none) && !tests.length, 'none: a reason, only after a failed review and with no test file changed')
      return append('tests', { commit, base, files: [], none: t.none, evidence: t.none, output: '' })
    }
    need(str(t.evidence), 'evidence: which tests fail and why that is the right reason')
    need(tests.length, 'no committed test files under test_paths')
    need(t.test_command === undefined || str(t.test_command), 'test_command: a non-empty string, when given')
    need(!config().test || t.test_command === undefined, 'leave out test_command: .claude/diplom.json sets it')
    const s = suite(recs, t.test_command ?? testCommand(recs))
    need(!s.green || (testRound && t.passes_already === true), 'the gate tests pass: the new tests do not fail yet, or test_command does not run them')
    append('tests', { commit, base, files: tests, evidence: t.evidence, output: s.tail.slice(-1500), ...(t.test_command !== undefined && { test_command: t.test_command }) })
  },
  stuck() {
    guard('code'); const s = input()
    requireClean() // the planner's tests step needs a clean worktree; uncommitted code would block it for good
    need(str(s.reason), 'reason: what you tried, what is missing, and any test you believe is wrong')
    append('stuck', { reason: s.reason, ...(str(s.detail) && { detail: s.detail }), head: head() })
  },
  // The planner's answer to a stuck coder: tests changes the tests itself, instruct gives the coder a
  // clearer instruction, stop ends the run.
  decision() {
    const recs = guard('decide'), d = input()
    need(['tests', 'instruct', 'stop'].includes(d.action) && str(d.reason), 'action: tests, instruct or stop; and a reason')
    need(d.action === 'stop' || str(d.change), 'change: what the coder must do, or for tests, what the new tests cover')
    append('decision', { action: d.action, reason: d.reason, change: d.change, head: head() })
    if (d.action === 'stop') append('stop', { reason: d.reason })
  },
  done() {
    const recs = guard('code'), t = todo(recs), { changes } = optionalInput() ?? {}
    need(changes === undefined || (typeof changes === 'string' && changes.length <= MAX_CHANGES), `changes: text, at most ${MAX_CHANGES} characters`)
    requireClean()
    // After a planner's test change the code may already be right; the gate below decides.
    // Likewise when the tests step already changed every file a failed review named, as for a finding about a test.
    const tested = t?.type === 'review' ? names(git('diff', '--no-renames', '--name-only', '-z', t.head, startOf(recs, t))) : []
    const answered = t?.type === 'review' && t.findings.every(f => tested.includes(f.file))
    need(t?.action === 'tests' || answered || head() !== startOf(recs, t), 'no new commit since this work was asked for; if nothing can be changed, record "stuck"')
    const bad = unapproved(recs)
    need(!bad.length, `test files changed without approval: ${bad}. Restore them (see "show") and record "stuck" if a test must change.`)
    const s = gatedSuite(recs)
    need(s.green, `the gate tests are red:\n${s.tail}`)
    fetchBase() // so that a base that moved on origin is noticed now
    // Size of the whole branch so far; -z keeps unusual file names whole.
    const diff = names(git('diff', '--no-renames', '--numstat', '-z', forkPoint(), 'HEAD'))
      .map(line => { const [added, removed, ...file] = line.split('\t'); return { file: file.join('\t'), added: +added || 0, removed: +removed || 0 } })
    append('done', { head: head(), diff, ...(changes ? { changes } : {}) })
  },
  rebase() {
    const recs = guard('rebase'), r = rebaseOnto(recs)
    if (r.conflicts !== undefined) refuse(`conflicts in: ${r.conflicts || '(none; see git status)'}\nResolve, git add, and run "rebase" again.\n${r.output}`)
  },
  review() {
    const recs = guard('review'), v = input()
    need(typeof v.pass === 'boolean' && typeof v.test_diff_ok === 'boolean' && Array.isArray(v.findings), 'pass, test_diff_ok and findings are required')
    need(v.findings.every(f => str(f?.problem)), 'every finding needs a problem')
    need((v.followups ?? []).every(f => str(f?.title) && str(f?.description)), 'every follow-up needs title and description')
    requireClean()
    const findings = [...v.findings, ...unapproved(recs).map(file => ({ file, problem: 'test file changed after the planner committed it' }))]
    if (!v.test_diff_ok && !findings.length) refuse('test_diff_ok is false: say why in findings')
    const pass = v.pass && v.test_diff_ok && !findings.length
    if (pass) fetchBase()
    need(pass || findings.length, 'a failed review needs at least one finding')
    need(pass || (str(v.summary) && v.summary.length <= 600), 'a failed review needs a summary of at most 600 characters: what failed and the common cause')
    append('review', { head: head(), pass, test_diff_ok: v.test_diff_ok, ...(!pass && { summary: v.summary }), findings, followups: v.followups ?? [] })
  },
  stop() {
    need(next(read()).next !== 'code', 'the coder cannot stop; when stuck, record "stuck" instead')
    const s = input(); need(str(s.reason), 'reason is required'); append('stop', s)
  },

  // For the person only. No agent has a terminal, and Claude Code marks the processes its tools start.
  // The README lists the deny rule that goes with this and what neither of them stops.
  'human-reset'() {
    need(isatty(0) && isatty(1) && !process.env.CLAUDE_CODE_CHILD_SESSION, 'only a person can reset limits, in their own terminal outside Claude Code')
    const recs = read().filter(r => r.type !== 'stop'), n = recs.length ? next(recs) : {}
    need(n.next === 'stop', 'this issue is not stopped at a limit')
    console.log(`${id} is stopped at ${n.reason}. Used: ${JSON.stringify(used(recs))}\nType the issue id to give it a full new set of limits:`)
    const buf = Buffer.alloc(200)
    need(buf.toString('utf8', 0, readSync(0, buf)).trim() === id, 'not confirmed; nothing changed')
    run = last(recs, 'run').run
    append('reset', { limit: n.reason, used: used(recs) })
    console.log(`Reset recorded in ${FILE}. Continue with: /jodel ${id}`)
    process.exit(0)
  },

  // Optional arguments are the parsed instructions: squash, keep.
  'merge-start'() {
    need(last(read(), 'done'), 'nothing to merge for this issue; run /jodel first')
    const options = [token, ...extra].filter(Boolean)
    need(options.every(o => ['squash', 'keep'].includes(o)), 'only squash and keep are options')
    begin('merge', { squash: options.includes('squash'), keep: options.includes('keep') })
  },
  // Brings the branch up to date, tests it and moves the local base branch forward. Any refusal leaves the base as it was.
  merge() {
    let recs = guard('merge')
    const fail = (reason, detail) => append('stop', { reason, detail })
    if (!existsSync(WT)) return fail('not_ready', 'the worktree is missing; run /jodel')
    const before = next(recs).next
    if (!['ready', 'rebase'].includes(before) || rebasing()) return fail('not_ready', `/jodel has work left: ${before}`)
    if (git('status', '--porcelain')) return fail('not_ready', 'the worktree is not clean')
    fetchBase()
    if (!isAncestor(baseRef(), head())) {
      const r = rebaseOnto(recs)
      if (r.conflicts !== undefined) { git('rebase', '--abort'); return fail('merge_conflict', `conflicts in: ${r.conflicts}; run /jodel`) }
      recs = read()
      if (r.problems.length) return fail('not_green', `${r.problems.join('\n')}\nRun /jodel.`)
    } else {
      const s = gatedSuite(recs)
      if (!s.green) return fail('not_green', s.tail)
    }
    const h = head()
    if (reviewedHead(recs) !== h) return fail('needs_review', 'this commit has not passed review; run /jodel')
    const onto = git('rev-parse', baseRef()), local = tip(`refs/heads/${BASE}`)
    const commit = last(recs, 'run').squash ? git('commit-tree', `${h}^{tree}`, '-p', onto, '-m', `${id}: ${titleOf(recs)}`) : h
    // Where the base is checked out, its files must move with it; elsewhere only the ref does.
    const checkout = sh('git', ['worktree', 'list', '--porcelain']).split('\n\n').find(w => w.split('\n').includes(`branch refs/heads/${BASE}`))
    const r = checkout
      ? spawnSync('git', ['merge', '-q', '--ff-only', commit], { cwd: checkout.split('\n')[0].slice('worktree '.length), encoding: 'utf8' })
      : spawnSync('git', ['update-ref', `refs/heads/${BASE}`, commit, local], { cwd: MAIN, encoding: 'utf8' })
    if (r.status !== 0) return fail('not_merged', `${BASE} was not updated: ${(r.stderr || r.stdout).trim().slice(-500)}`)
    append('merged', { head: h, commit, into: BASE })
  },
  finish() {
    const recs = guard('finish'), left = []
    const attempt = (what, bin, args) => { const r = spawnSync(bin, args, { cwd: MAIN, encoding: 'utf8' }); if (r.status !== 0) left.push(`${what}: ${(r.stderr || r.stdout || '').trim().slice(-500)}`); return r }
    const task = taskOf(recs)
    if (!task && issue().status !== 'closed') attempt('close issue', 'bd', ['close', id, `--reason=Merged into ${BASE} at ${last(recs, 'merged').commit ?? last(recs, 'merged').head}`])
    const { keep } = last(recs, 'run')
    if (!keep && existsSync(WT)) attempt('remove worktree', 'git', ['worktree', 'remove', WT])
    const tip = sh('git', ['rev-parse', '-q', '--verify', `refs/heads/${BRANCH}`], { ok: [0, 1] }).stdout.trim()
    if (tip && tip === last(recs, 'merged').head && !existsSync(WT)) attempt('delete local branch', 'git', ['branch', '-q', '-D', BRANCH])
    const filed = new Set(recs.filter(r => r.type === 'followup').map(r => r.title))
    for (const f of task ? [] : followups(recs)) if (!filed.has(f.title)) {
      const r = attempt(`file follow-up "${f.title}"`, 'bd', ['create', `--title=${f.title}`, `--description=${f.description}`, `--deps=discovered-from:${id}`, '--silent'])
      // ponytail: a crash exactly between create and this append files a duplicate on rerun.
      if (r.status === 0) { filed.add(f.title); append('followup', { title: f.title, bead: r.stdout.trim() }) }
    }
    if (left.length) append('stop', { reason: 'cleanup_incomplete', detail: left.join('; ') }); else append('finished')
  },
  // The commands that publish a ready branch as a pull request. The agent runs them, not this tool, so that
  // permission rules on "git push" see them.
  pr() {
    const recs = guard('ready')
    requireClean()
    fetchBase()
    // A branch started from unpushed local commits would publish them too.
    if (!isAncestor(forkPoint(), `refs/remotes/origin/${BASE}`)) {
      console.log(JSON.stringify({ blocked: `local ${BASE} has commits that are not on origin, and the pull request would publish them; push ${BASE} first, then run /jodel --pr again` })); process.exit(0)
    }
    const h = head(), remote = tip(`refs/remotes/origin/${BRANCH}`)
    // After a rebase the branch must be overwritten, but only if origin still has exactly what a run pushed.
    const lease = remote && !isAncestor(remote, h) && recs.some(r => r.type === 'pr' && r.head === remote) ? ` --force-with-lease=${BRANCH}:${remote}` : ''
    const changes = recs.filter(r => r.type === 'done' && r.changes).map(r => r.changes)
    const body = [`Issue: ${id}`, '## Acceptance criteria', last(recs, 'plan').criteria.map(c => `- ${c}`).join('\n'),
      ...(changes.length ? ['## Changes', changes.join('\n\n')] : []), `Reviewed by /jodel at ${h}.`].join('\n\n')
    const file = join(MAIN, '.claude/state', `${id}.pr.md`)
    writeFileSync(file, body.replace(/@(?=\w)/g, '@\u200b') + '\n') // so that GitHub notifies nobody
    // Named, so that gh does not pick the parent of a fork. Without any password the URL may hold.
    const repo = quote(sh('git', ['remote', 'get-url', 'origin']).replace(/^(https?:\/\/)[^/@]*@/, '$1'))
    const title = `${id}: ${titleOf(recs)}`.replace(/[^\p{L}\p{N} .,:_()/#+-]+/gu, ' ')
    const where = `--repo ${repo} --head ${BRANCH} --base ${quote(BASE)}`
    append('pr', { head: h })
    console.log(JSON.stringify({
      push: `git push${lease} origin ${BRANCH}`,
      find: `gh pr list ${where} --state open --json url --jq '.[0].url // empty'`,
      create: `gh pr create ${where} --title ${quote(title)} --body-file ${quote(file)}`,
    })); process.exit(0)
  },
  // Read-only. `show <issue>` gives the current step only what it reads; `show <issue> <section>` one full section.
  show() {
    const recs = read()
    if (token) {
      need(Object.hasOwn(SECTIONS, token), `unknown section "${token}"; one of: ${Object.keys(SECTIONS).join(' ')}`)
      console.log(JSON.stringify(SECTIONS[token](recs) ?? null, null, 1)); process.exit(0)
    }
    const step = next(recs).next, fields = fieldsOf(recs, step)
    const out = { user_guidance: recs.filter(r => r.type === 'guidance').map(r => r.text), worktree: WT, base_branch: BASE, base: forkPoint() }
    if (taskOf(recs)) out.task = taskOf(recs)
    const { test, build } = config()
    if (test || build) out.configured = { test, build } // undefined is left out of the JSON
    for (const name of READS[step] ?? []) { const value = fields[name](); if (!empty(value)) out[name] = value }
    if (step === 'review') out.last_reviewed = lastReviewed(recs) // undefined is left out of the JSON
    console.log(JSON.stringify(out, null, 1)); process.exit(0)
  },
}
// What `show` adds for each step, on top of user_guidance, worktree, base_branch and base. Empty values
// are left out. A step not listed (plan, rebase, ready, stop) gets only those four.
const READS = {
  challenge: ['plan', 'challenge'], // the second challenge sees what the first one found
  plan: ['challenge', 'earlier_findings', 'previous_plan'],
  tests: ['plan', 'challenge', 'requested_work', 'unapproved_test_edits'],
  code: ['plan', 'requested_work', 'approved_test_tree', 'unapproved_test_edits', 'map', 'guides'],
  decide: ['plan', 'open_stuck', 'earlier_decisions'],
  review: ['plan', 'approved_test_tree', 'unapproved_test_edits', 'earlier_findings', 'map', 'changes', 'gates', 'probe', 'guides'],
}
// The plan fields a step reads; a step not listed here reads the whole plan.
const PLAN_FIELDS = {
  code: ['criteria', 'approach', 'test_command', 'test_paths', 'notes'],
  decide: ['criteria', 'test_paths', 'notes'],
  review: ['criteria', 'property_tests', 'test_command', 'test_paths', 'notes'],
}
// Full sections for `show <issue> <section>`, as recorded.
const SECTIONS = {
  plan: recs => currentPlan(recs),
  tests: recs => last(recs, 'tests'),
  stuck: recs => recs.filter(r => r.type === 'stuck' || r.type === 'request'),
  decisions: recs => recs.filter(r => r.type === 'decision'),
  reviews: recs => recs.filter(r => r.type === 'review'),
  challenges: recs => recs.filter(r => r.type === 'challenge'),
  map: recs => last(recs, 'plan')?.map,
  changes: recs => recs.filter(r => r.type === 'done' && r.changes).map(r => ({ head: r.head, changes: r.changes })),
  gates: recs => recs.filter(r => r.type === 'gate'),
  probe: recs => last(recs, 'plan')?.probe,
}
const empty = v => v == null || v === '' || (typeof v === 'object' && Object.keys(v).length === 0)
const pick = (obj, keys) => Object.fromEntries(keys.filter(k => !empty(obj?.[k])).map(k => [k, obj[k]]))
const without = (obj, keys) => Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)))
// An older failed review, as the next coder or planner needs it: its summary, and the files it named.
const olderReview = r => ({
  head: r.head,
  summary: r.summary ?? r.findings.map(f => f.problem.slice(0, 150)), // records from before summaries existed
  files: [...new Set(r.findings.map(f => f.file).filter(Boolean))],
})
// The open work as the coder or planner reads it: a failed review by its summary and findings alone.
function requestedWork(recs, open, step) {
  if (!open) return undefined
  // A plan made after the failed review replaces its design, so its findings and suggested patches are not the task.
  if (step === 'code' && open.type === 'review' && recs.findLastIndex(r => r.type === 'plan') > recs.indexOf(open)) {
    return { type: 'replan', rejected: open.summary, work: 'implement the new plan until the tests pass; it replaces the rejected design, so remove the code it no longer needs instead of patching it' }
  }
  if (open.type === 'tests') return 'implement the plan until the tests pass'
  if (open.type === 'review') return pick(open, ['type', 'head', 'summary', 'findings'])
  return without(open, ['ts', 'run', 'seq'])
}
// The plan as it stands: its test_command is the latest one the gates run.
const currentPlan = recs => last(recs, 'plan') && { ...without(last(recs, 'plan'), ['skip']), test_command: testCommand(recs) }
// One thunk per field, so that git runs only for the fields a step reads.
function fieldsOf(recs, step) {
  const plan = currentPlan(recs), tests = last(recs, 'tests'), open = tests && todo(recs)
  const approving = tests && !rebasing()
  return {
    plan: () => PLAN_FIELDS[step] ? pick(plan, PLAN_FIELDS[step]) : plan,
    previous_plan: () => pick(plan, ['criteria', 'approach', 'test_command', 'test_paths', 'probe']),
    // A failed challenge goes to the planner; the notes of a passing one go to the first tests, or nobody sees them.
    challenge: () => {
      const c = last(recs, 'challenge')
      return step !== 'tests' || (!tests && c?.pass && c.findings.length) ? c : undefined
    },
    requested_work: () => requestedWork(recs, open, step),
    approved_test_tree: () => approving ? movedTree(tests.commit, tests.base) : undefined, // git diff <this> HEAD -- <test_paths> = edits since approval
    unapproved_test_edits: () => approving ? unapproved(recs) : undefined,
    map: () => plan?.map,
    open_stuck: () => pendingStuck(recs),
    earlier_decisions: () => recs.filter(r => r.type === 'decision').map(d => `${d.action ?? (d.approved ? 'approved' : 'rejected')}: ${d.reason}`),
    earlier_findings: () => {
      const reviews = recs.filter(r => r.type === 'review' && r.findings.length)
      return reviews.map((r, i) => (i === reviews.length - 1 ? { head: r.head, findings: r.findings } : olderReview(r)))
    },
    changes: () => last(recs, 'done')?.changes,
    gates: () => recs.filter(r => r.type === 'gate' && r.head === head()),
    probe: () => plan?.probe,
    // Chosen here by file name, so that no agent decides whether a guide applies.
    guides: () => guides([...(plan?.map ?? []).map(m => m.file), ...(last(recs, 'plan')?.skip?.files_to_change ?? []),
      ...names(git('diff', '--name-only', '-z', forkPoint(), 'HEAD'))].map(String)),
  }
}
const mapOk = map => Array.isArray(map) && map.every(e => str(e?.file) && (e.lines === undefined || str(e.lines))
  && (e.functions === undefined || str(e.functions) || (Array.isArray(e.functions) && e.functions.every(str))))
const probeOk = p => str(p?.build_base) && str(p?.command) && Number.isInteger(p?.timeout_seconds) && p.timeout_seconds >= 1 && p.timeout_seconds <= 60
if (!Object.hasOwn(commands, cmd ?? '')) refuse(`unknown command; one of: ${Object.keys(commands).join(' ')}`)
commands[cmd]()
console.log(JSON.stringify(summary(), null, 1))
