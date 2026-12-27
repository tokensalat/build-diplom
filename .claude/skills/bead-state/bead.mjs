#!/usr/bin/env node
// State machine and gates for /diplom and /diplom-merge. Workflow scripts cannot touch the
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

const MAX_REVIEWS = 3, MAX_PR_REVIEWS = 2, MAX_BOT_ROUNDS = 2, MAX_TEST_REQUESTS = 2
const MAX_WAITS = 4 // watch calls per run, each at most WATCH_MS
const WATCH_MS = +(process.env.BEAD_WATCH_MS ?? 540_000) // below the 10-minute Bash limit
const SETTLE_MS = +(process.env.BEAD_SETTLE_MS ?? 180_000) // time bots get to comment after CI ends
const POLL_MS = +(process.env.BEAD_POLL_MS ?? 20_000)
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
const gh = (...a) => JSON.parse(sh('gh', a))
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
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
const fetchMaster = () => { git('fetch', '-q', 'origin', BASE); return git('rev-parse', `origin/${BASE}`) }
const isAncestor = (a, b) => sh('git', ['merge-base', '--is-ancestor', a, b], { cwd: WT, ok: [0, 1] }).status === 0
const rebasing = () => ['rebase-merge', 'rebase-apply'].some(d => existsSync(git('rev-parse', '--path-format=absolute', '--git-path', d)))
const requireClean = () => { const s = git('status', '--porcelain'); if (s) refuse(`worktree is not clean; commit your change or delete stray files:\n${s}`) }
// The tree a purely mechanical move of `commit` from oldBase to the current base would give.
const movedTree = (commit, oldBase) => sh('git', ['merge-tree', '--write-tree', `--merge-base=${oldBase}`, commit, git('merge-base', 'HEAD', `origin/${BASE}`)], { cwd: WT, ok: [0, 1] }).stdout.split('\n')[0]
// Test files whose content is not what the planner committed and no approval covers.
// ponytail: per file. Tests living inside source files are invisible here; only Opus sees those.
function unapproved(recs) {
  const t = last(recs, 'tests'), p = last(recs, 'plan')
  const allowed = p.allowed_test_edits.map(e => e.file)
  return names(git('diff', '--no-renames', '--name-only', '-z', movedTree(t.commit, t.base), 'HEAD', '--', ...p.test_paths)).filter(f => !allowed.includes(f))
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

// ---- derived state ------------------------------------------------------------------
const stop = reason => ({ next: 'stop', reason })
const fixes = r => (r.type === 'triage' ? r.items.filter(i => i.verdict === 'fix') : [])
// Limits count from the last human reset; everything else still sees the whole history.
function used(recs) {
  const from = recs.findLastIndex(r => r.type === 'reset') + 1, pr = recs.findIndex(r => r.type === 'pr')
  const inPr = i => pr >= 0 && i > pr
  const n = f => recs.filter((r, i) => i >= from && f(r, i)).length
  return {
    reviews: n((r, i) => r.type === 'review' && !inPr(i)),
    pr_reviews: n((r, i) => r.type === 'review' && inPr(i)), // everything after the PR opened: bot, CI and conflict fixes
    bot_fix_rounds: n(r => fixes(r).length > 0),
    test_requests: n(r => r.type === 'request' || r.type === 'stuck'), // a stuck coder is a test-change request; legacy requests count too
  }
}
const failedSinceReset = recs => recs.slice(recs.findLastIndex(r => r.type === 'reset') + 1).filter(r => r.type === 'review' && !r.pass).length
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
const TEST_ROUND = t => t?.type === 'review' || (t?.type === 'decision' && t.action === 'tests')
// The record that currently asks for a code change, if any.
function todo(recs) {
  let t
  for (const r of recs) {
    if (r.type === 'tests') { if (!TEST_ROUND(t)) t = r }
    else if (r.type === 'decision' && ['tests', 'instruct'].includes(r.action)) t = r
    else if ((r.type === 'review' && !r.pass) || (r.type === 'rebase' && r.problems.length) || fixes(r).length) t = r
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
// Before the tests: a plan, one challenge of it, and a revised plan when the challenge failed.
function beforeTests(recs) {
  const plan = last(recs, 'plan'), challenge = last(recs, 'challenge')
  if (!plan) return { next: 'plan' }
  if (!challenge) return { next: 'challenge' }
  const replanned = recs.indexOf(plan) > recs.indexOf(challenge)
  return !challenge.pass && !replanned ? { next: 'plan' } : { next: 'tests' }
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
  const t = todo(recs), h = head()
  const spent = last(recs, 'pr') ? u.pr_reviews >= MAX_PR_REVIEWS && 'pr_review_limit' : u.reviews >= MAX_REVIEWS && 'review_limit'
  if (t?.type === 'review' && spent) return stop(spent)
  // Two failed reviews before a PR mean the approach is wrong: plan again rather than patch it.
  if (t?.type === 'review' && !last(recs, 'pr') && failedSinceReset(recs) >= 2 && recs.findLastIndex(r => r.type === 'plan') < recs.indexOf(t)) return { next: 'plan' }
  if (u.bot_fix_rounds > MAX_BOT_ROUNDS && t?.type === 'triage') return stop('bot_fix_limit')
  if (TEST_ROUND(t) && !recs.slice(recs.indexOf(t) + 1).some(r => r.type === 'tests')) return { next: 'tests' }
  if (t || h !== recordedHead(recs)) return { next: 'code' }
  if (!isAncestor(recs.findLast(r => r.master).master, h)) return { next: 'rebase' }
  if (reviewedHead(recs) !== h) return spent ? stop(spent) : { next: 'review' }
  if (last(recs, 'pr')?.head !== h) return { next: 'pr' }
  const sinceRun = recs.slice(recs.findLastIndex(r => r.type === 'run'))
  const w = last(sinceRun, 'watch')
  if (w?.head === h && w.ci !== 'pending') {
    const handled = handledKeys(recs)
    return w.ci === 'fail' || w.findings.some(f => !handled.has(f.key)) ? { next: 'triage' } : { next: 'ready' }
  }
  return sinceRun.filter(r => r.type === 'watch' && r.head === h && r.ci === 'pending').length >= MAX_WAITS ? stop('ci_timeout') : { next: 'watch' }
}
function mergeNext(recs) {
  if (last(recs, 'finished')) return { next: 'recommend' }
  if (recs.at(-1).type === 'stop') return stop(recs.at(-1).reason)
  return { next: last(recs, 'merged') ? 'finish' : 'merge' }
}
const handledKeys = recs => new Set(recs.filter(r => r.type === 'triage').flatMap(r => r.items.map(i => i.key)))
const followups = recs => recs.flatMap(r => r.followups ?? [])

function summary() {
  const recs = read(), pr = last(recs, 'pr'), merge = last(recs, 'run')?.workflow === 'merge'
  const n = merge ? mergeNext(recs) : next(recs)
  const s = { tool: fileURLToPath(import.meta.url), run, seq: recs.length, ...n, repo: MAIN, worktree: WT, state_file: FILE, ...used(recs) }
  if (pr) s.pr = pr.url
  if (taskOf(recs)) s.adhoc = true
  if (n.next === 'plan' && !last(recs, 'plan')) s.issue_file = ISSUE_FILE
  if (n.next === 'merge') s.merge_command = recs.findLast(r => r.merge_command)?.merge_command
  if (['stop', 'ready', 'recommend'].includes(n.next)) s.report = report(recs)
  return s
}
function report(recs) {
  const out = [], st = recs.findLast(r => ['stuck', 'request'].includes(r.type)), rev = last(recs, 'review'), w = last(recs, 'watch')
  for (const c of last(recs, 'plan')?.criteria ?? []) out.push(`criterion: ${c}`)
  if (recs.at(-1).type === 'stop' && recs.at(-1).detail) out.push(`detail: ${recs.at(-1).detail}`)
  if (rev && !rev.pass) for (const f of rev.findings) out.push(`last failed review: ${f.file ?? '-'}: ${f.problem}`)
  if (st) out.push(`last stuck: ${st.reason}${pendingStuck(recs) ? ' (undecided)' : ''}`)
  if (w && w.ci !== 'pass') out.push(`ci: ${w.ci}${w.checks ? '' : ', no checks reported'} ${w.failed.map(f => f.name).join(', ')}`)
  for (const r of recs) if (r.type === 'triage') for (const i of r.items) if (i.verdict === 'dismiss') out.push(`bot finding dismissed: ${i.key}: ${i.reason}`)
  for (const r of recs) if (r.type === 'reset') out.push(`limits reset by hand: ${r.ts} after ${r.limit}`)
  if (last(recs, 'finished')) for (const r of recs) if (r.type === 'followup') out.push(`follow-up filed: ${r.bead}: ${r.title}`)
  if (last(recs, 'finished') && taskOf(recs)) for (const f of followups(recs)) out.push(`follow-up, not filed: ${f.title}: ${f.description}`)
  return out.join('\n').slice(0, 6000)
}

// ---- GitHub -------------------------------------------------------------------------
function observe(pr, recs) {
  const view = gh('pr', 'view', String(pr.number), '--json', 'state,headRefOid,mergeable,reviewDecision')
  const hasCi = config().ci !== false
  let checks = []
  if (hasCi) {
    const c = sh('gh', ['pr', 'checks', String(pr.number), '--json', 'name,bucket,link'], { ok: [0, 1, 8] })
    try { checks = JSON.parse(c.stdout) } catch { if (!/no checks/i.test(c.stderr)) refuse(`gh pr checks: ${c.stderr}`) }
  }
  const failed = checks.filter(k => ['fail', 'cancel'].includes(k.bucket))
  const ci = !hasCi ? 'pass' : !checks.length || checks.some(k => k.bucket === 'pending') ? 'pending' : failed.length ? 'fail' : 'pass'
  const api = path => gh('api', '--paginate', '--slurp', `repos/{owner}/{repo}/${path}`).flat()
  const handled = handledKeys(recs)
  const findings = [['inline', `pulls/${pr.number}/comments`], ['review', `pulls/${pr.number}/reviews`], ['comment', `issues/${pr.number}/comments`]]
    .flatMap(([kind, path]) => api(path).filter(x => x.user?.type === 'Bot' && x.body?.trim()).map(x => ({
      key: `${kind}:${x.id}:${x.updated_at ?? x.submitted_at}`, author: x.user.login, path: x.path, line: x.line, body: x.body.slice(0, 4000) })))
    .filter(f => !handled.has(f.key))
  return { view, ci, checks: checks.length, failed, findings }
}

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
function begin(workflow) {
  // Ignore our two folders in this clone only, so no repository needs a .gitignore change.
  for (const p of ['.claude/state/', '.claude/worktrees/']) if (sh('git', ['check-ignore', '-q', `${p}x`], { ok: [0, 1] }).status !== 0) {
    const info = join(sh('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'info')
    mkdirSync(info, { recursive: true })
    appendFileSync(join(info, 'exclude'), `\n/${p}\n`)
  }
  run = randomBytes(4).toString('hex')
  mkdirSync(dirname(FILE), { recursive: true })
  append('run', { workflow, session: process.env.CLAUDE_CODE_SESSION_ID, version: version(), config: config() })
}
// One hash over the installed workflow, so that runs before and after a change to it can be told apart.
function version() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../..'), hash = createHash('sha256')
  for (const f of ['skills/bead-state/bead.mjs', 'skills/bead-state/SKILL.md', 'skills/bead-coding/SKILL.md', 'skills/bead-shipping/SKILL.md',
    'workflows/diplom.js', 'workflows/diplom-merge.js', 'agents/bead-planner.md', 'agents/bead-coder.md', 'agents/bead-reviewer.md', 'agents/bead-pr.md', 'agents/scout.md']) {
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
  need(c && typeof c === 'object' && !Array.isArray(c) && Object.entries(c).every(([k, v]) => k === 'ci' ? typeof v === 'boolean'
    : k === 'risky_paths' ? Array.isArray(v) && v.every(repoPath) : ['base', 'test', 'build'].includes(k) && str(v)),
    `${file}: only "base", "test", "build" (texts), "ci" (true or false) and "risky_paths" (a list of paths inside the repository) are allowed`)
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
    if (base && !recordedBase()) append('base', { branch: base })
    if (task && !taskOf(recs)) append('task', { text: task })
    if (guidance && guidance !== last(recs, 'guidance')?.text) append('guidance', { text: guidance })
    if (!last(recs, 'plan')) writeFileSync(ISSUE_FILE, (task ?? sh('bd', ['show', id])) + '\n')
    sh('git', ['worktree', 'prune'])
    if (!existsSync(WT)) {
      sh('git', ['fetch', '-q', 'origin', BASE])
      append('worktree', { path: WT, branch: BRANCH }) // before creating it, so a crash in between can resume
      sh('git', ['worktree', 'add', '-q', ...(branch ? [WT, BRANCH] : ['--no-track', '-b', BRANCH, WT, `origin/${BASE}`])])
    }
  },
  plan() {
    const recs = guard('plan'), p = input()
    need(Array.isArray(p.criteria) && p.criteria.length && p.criteria.every(str), 'criteria: non-empty list of strings')
    need(Array.isArray(p.test_paths) && p.test_paths.length && p.test_paths.every(str), 'test_paths: non-empty list of git pathspecs')
    const { test } = config()
    need(!test || p.test_command === undefined, 'leave out test_command: .claude/diplom.json sets it')
    need((test || str(p.test_command)) && str(p.approach) && str(p.property_tests), 'test_command, approach and property_tests are required strings')
    need(p.map === undefined || (mapOk(p.map) && JSON.stringify(p.map).length <= MAX_MAP), `map: a list of {file, lines?, functions?}, at most ${MAX_MAP} characters as JSON`)
    need(p.probe === undefined || (probeOk(p.probe) && JSON.stringify(p.probe).length <= MAX_PROBE), `probe: {build_base, command, timeout_seconds: 1 to 60}, at most ${MAX_PROBE} characters as JSON`)
    requireClean()
    const s = gatedSuite([{ ...p, type: 'plan' }])
    need(s.green, `the gate tests must pass before any change, or "tests fail first" proves nothing:\n${s.tail}`)
    // Only the first plan is challenged, so only that one says whether the challenge could have been skipped.
    append('plan', { ...pick(p, ['criteria', 'approach', 'test_command', 'test_paths', 'property_tests', 'map', 'probe']),
      ...(!last(recs, 'plan') && { skip: skipRecord(p, p.skip) }), allowed_test_edits: [], notes: [] })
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
    const base = git('merge-base', 'HEAD', `origin/${BASE}`), commit = head(), from = testRound ? open.head : base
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
    need(str(s.reason), 'reason: what you tried, what is missing, and any test you believe is wrong')
    append('stuck', { reason: s.reason, head: head() })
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
    need(head() !== startOf(recs, t), 'no new commit since this work was asked for; if nothing can be changed, record "stuck"')
    const bad = unapproved(recs)
    need(!bad.length, `test files changed without approval: ${bad}. Restore them (see "show") and record "stuck" if a test must change.`)
    const s = gatedSuite(recs)
    need(s.green, `the gate tests are red:\n${s.tail}`)
    const master = fetchMaster()
    // Size of the whole branch so far; -z keeps unusual file names whole.
    const diff = names(git('diff', '--no-renames', '--numstat', '-z', git('merge-base', 'HEAD', master), 'HEAD'))
      .map(line => { const [added, removed, ...file] = line.split('\t'); return { file: file.join('\t'), added: +added || 0, removed: +removed || 0 } })
    append('done', { head: head(), master, diff, ...(changes ? { changes } : {}) })
  },
  rebase() {
    const recs = guard('rebase')
    const going = rebasing()
    if (!going) requireClean()
    // Changelog conflicts keep both sides mechanically.
    const attrs = join(tmpdir(), `bead-${id}-${run}.attributes`)
    writeFileSync(attrs, `${CHANGELOG} merge=union\n`)
    const r = sh('git', ['-c', `core.attributesFile=${attrs}`, 'rebase', ...(going ? ['--continue'] : [recs.findLast(x => x.master).master])], { cwd: WT, ok: [0, 1] })
    rmSync(attrs)
    if (rebasing()) refuse(`conflicts in: ${git('diff', '--name-only', '--diff-filter=U') || '(none; see git status)'}\nResolve, git add, and run "rebase" again.\n${(r.stdout + r.stderr).slice(-1500)}`)
    need(r.status === 0, `rebase failed: ${r.stderr}`)
    const from = recordedHead(recs), oldBase = git('merge-base', from, `origin/${BASE}`)
    // The review carries over only if the result is what git merges on its own, changelogs aside.
    const other = names(git('diff', '--no-renames', '--name-only', '-z', movedTree(from, oldBase), 'HEAD', '--', '.', `:(exclude,glob)**/${CHANGELOG}`))
    const s = gatedSuite(recs), bad = unapproved(recs), problems = []
    if (!s.green) problems.push(`the gate tests are red after the rebase:\n${s.tail}`)
    if (bad.length) problems.push(`test files differ from the approved ones after the rebase: ${bad}`)
    append('rebase', { from, head: head(), carried: !other.length && !problems.length, problems })
  },
  review() {
    const recs = guard('review'), v = input()
    need(typeof v.pass === 'boolean' && typeof v.test_diff_ok === 'boolean' && Array.isArray(v.findings), 'pass, test_diff_ok and findings are required')
    need(v.findings.every(f => str(f?.problem)), 'every finding needs a problem')
    need((v.followups ?? []).every(f => str(f?.title) && str(f?.description)), 'every follow-up needs title and description')
    requireClean()
    const findings = [...v.findings, ...unapproved(recs).map(file => ({ file, problem: 'test file changed without an approved plan entry' }))]
    if (!v.test_diff_ok && !findings.length) refuse('test_diff_ok is false: say why in findings')
    const pass = v.pass && v.test_diff_ok && !findings.length
    need(pass || findings.length, 'a failed review needs at least one finding')
    need(pass || (str(v.summary) && v.summary.length <= 600), 'a failed review needs a summary of at most 600 characters: what failed and the common cause')
    append('review', { head: head(), pass, test_diff_ok: v.test_diff_ok, ...(!pass && { summary: v.summary }), findings, followups: v.followups ?? [], ...(pass && { master: fetchMaster() }) })
  },
  pr() {
    const recs = guard('pr'), h = head(), known = last(recs, 'pr')
    for (let i = 0; ; i++) {
      const prs = gh('pr', 'list', '--head', BRANCH, '--state', 'open', '--json', 'number,url,headRefOid,baseRefName')
      need(prs.length === 1, `expected one open PR for ${BRANCH}, found ${prs.length}`)
      const [p] = prs
      need(!known || known.number === p.number, `PR #${known?.number} was replaced by #${p.number}`)
      need(p.baseRefName === BASE, `the PR targets ${p.baseRefName}, not ${BASE}`)
      if (p.headRefOid === h) return append('pr', { number: p.number, url: p.url, head: h })
      need(i < 5, `the PR head is ${p.headRefOid}, not ${h}; push first`)
      sleep(Math.min(POLL_MS, 5000))
    }
  },
  watch() {
    const recs = guard('watch'), pr = last(recs, 'pr'), deadline = Date.now() + WATCH_MS
    let settled, o
    for (;;) {
      o = observe(pr, recs)
      if (o.view.state !== 'OPEN') return append('stop', { reason: `pr_${o.view.state.toLowerCase()}`, detail: `the PR is ${o.view.state}` })
      if (o.view.headRefOid !== pr.head) return append('stop', { reason: 'pr_head_moved', detail: `someone pushed ${o.view.headRefOid}` })
      const conflicting = o.view.mergeable === 'CONFLICTING'
      if (o.ci !== 'pending') settled ??= Date.now(); else settled = undefined
      const finished = settled !== undefined && Date.now() - settled >= SETTLE_MS
      if (conflicting || finished || Date.now() + POLL_MS > deadline)
        return append('watch', { head: pr.head, ci: finished && !conflicting ? o.ci : 'pending', checks: o.checks, failed: o.failed, findings: o.findings,
          review_decision: o.view.reviewDecision, ...(conflicting && { master: fetchMaster() }) })
      sleep(POLL_MS)
    }
  },
  triage() {
    const recs = guard('triage'), w = last(recs, 'watch'), { items } = input()
    const keys = [...w.findings.map(f => f.key), ...w.failed.map(f => `ci:${f.name}`)]
    need(Array.isArray(items) && items.every(i => ['fix', 'dismiss'].includes(i?.verdict) && str(i.reason)), 'items: [{key, verdict: fix|dismiss, reason}]')
    const got = items.map(i => i.key)
    need(keys.every(k => got.includes(k)) && got.every(k => keys.includes(k)), `items must cover exactly: ${keys.join(' ')}`)
    need(items.every(i => !i.key.startsWith('ci:') || i.verdict === 'fix'), 'a failing check cannot be dismissed')
    append('triage', { head: w.head, items })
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
    console.log(`Reset recorded in ${FILE}. Continue with: /diplom ${id}`)
    process.exit(0)
  },

  'merge-start'() {
    const before = read(), pr = last(before, 'pr')
    need(pr, 'no PR recorded for this issue; run /diplom first')
    begin('merge')
    if (last(before, 'merged')) return
    const fail = (reason, detail) => append('stop', { reason, detail })
    const o = observe(pr, before)
    if (o.view.state === 'MERGED') return append('merged', { head: o.view.headRefOid })
    if (o.view.state !== 'OPEN') return fail('pr_closed', 'the PR was closed without merging')
    if (!existsSync(WT)) return fail('not_ready', 'the worktree is missing; run /diplom')
    const n = next(read())
    if (!['watch', 'ready'].includes(n.next)) return fail('not_ready', `/diplom has work left: ${n.next} ${n.reason ?? ''}`)
    if (o.view.headRefOid !== reviewedHead(before)) return fail('head_not_reviewed', `PR head ${o.view.headRefOid} is not the reviewed commit`)
    if (o.ci !== 'pass') return fail('not_green', o.checks ? `CI is ${o.ci}` : 'no checks reported')
    if (o.findings.length) return fail('new_bot_findings', 'untriaged bot comments; run /diplom')
    if (o.view.mergeable !== 'MERGEABLE') return fail('not_mergeable', `GitHub says ${o.view.mergeable}`)
    if (o.view.reviewDecision === 'CHANGES_REQUESTED') return fail('changes_requested', 'a reviewer requested changes')
    const method = gh('repo', 'view', '--json', 'viewerDefaultMergeMethod').viewerDefaultMergeMethod.toLowerCase()
    append('merge_check', { head: pr.head, merge_command: `gh pr merge ${pr.number} --${method} --match-head-commit ${pr.head}` })
  },
  merged() {
    const pr = last(guard('merge'), 'pr'), v = gh('pr', 'view', String(pr.number), '--json', 'state,headRefOid')
    if (v.state === 'MERGED') return append('merged', { head: v.headRefOid })
    append('stop', { reason: 'not_merged', detail: `the PR is still ${v.state}. ${input().detail ?? ''}` })
  },
  finish() {
    const recs = guard('finish'), left = []
    const attempt = (what, bin, args) => { const r = spawnSync(bin, args, { cwd: MAIN, encoding: 'utf8' }); if (r.status !== 0) left.push(`${what}: ${(r.stderr || r.stdout || '').trim().slice(-500)}`); return r }
    const task = taskOf(recs)
    if (!task && issue().status !== 'closed') attempt('close issue', 'bd', ['close', id, `--reason=Merged in ${last(recs, 'pr').url}`])
    if (existsSync(WT)) attempt('remove worktree', 'git', ['worktree', 'remove', WT])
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
  // Read-only. `show <issue>` gives the current step only what it reads; `show <issue> <section>` one full section.
  show() {
    const recs = read()
    if (token) {
      need(Object.hasOwn(SECTIONS, token), `unknown section "${token}"; one of: ${Object.keys(SECTIONS).join(' ')}`)
      console.log(JSON.stringify(SECTIONS[token](recs) ?? null, null, 1)); process.exit(0)
    }
    const step = next(recs).next, fields = fieldsOf(recs, step)
    const out = { user_guidance: recs.filter(r => r.type === 'guidance').map(r => r.text), worktree: WT, base_branch: BASE, base: git('merge-base', 'HEAD', `origin/${BASE}`) }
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
  challenge: ['plan'],
  plan: ['challenge', 'earlier_findings', 'previous_plan'],
  tests: ['plan', 'requested_work', 'unapproved_test_edits'],
  code: ['plan', 'requested_work', 'approved_test_tree', 'unapproved_test_edits', 'untrusted_bot_output', 'map'],
  decide: ['plan', 'open_stuck', 'earlier_decisions'],
  review: ['plan', 'approved_test_tree', 'unapproved_test_edits', 'earlier_findings', 'triages', 'map', 'changes', 'gates', 'probe'],
  triage: ['untrusted_bot_output', 'triages'],
}
// The plan fields a step reads; a step not listed here reads the whole plan.
const PLAN_FIELDS = {
  code: ['criteria', 'approach', 'test_command', 'test_paths', 'allowed_test_edits', 'notes'],
  decide: ['criteria', 'test_paths', 'notes', 'allowed_test_edits'],
  review: ['criteria', 'property_tests', 'test_command', 'test_paths', 'allowed_test_edits', 'notes'],
}
// Full sections for `show <issue> <section>`, as recorded.
const SECTIONS = {
  plan: recs => currentPlan(recs),
  tests: recs => last(recs, 'tests'),
  stuck: recs => recs.filter(r => r.type === 'stuck' || r.type === 'request'),
  decisions: recs => recs.filter(r => r.type === 'decision'),
  reviews: recs => recs.filter(r => r.type === 'review'),
  triages: recs => recs.filter(r => r.type === 'triage'),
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
function requestedWork(open) {
  if (!open) return undefined
  if (open.type === 'tests') return 'implement the plan until the tests pass'
  if (open.type === 'review') return pick(open, ['type', 'head', 'summary', 'findings'])
  return without(open, ['ts', 'run', 'seq'])
}
// The plan as it stands: its test_command is the latest one the gates run.
const currentPlan = recs => last(recs, 'plan') && { ...without(last(recs, 'plan'), ['skip']), test_command: testCommand(recs) }
// One thunk per field, so that git runs only for the fields a step reads.
function fieldsOf(recs, step) {
  const plan = currentPlan(recs), tests = last(recs, 'tests'), open = tests && todo(recs), watch = last(recs, 'watch')
  const approving = tests && !rebasing()
  return {
    plan: () => PLAN_FIELDS[step] ? pick(plan, PLAN_FIELDS[step]) : plan,
    previous_plan: () => pick(plan, ['criteria', 'approach', 'test_command', 'test_paths', 'probe']),
    challenge: () => last(recs, 'challenge'),
    requested_work: () => requestedWork(open),
    approved_test_tree: () => approving ? movedTree(tests.commit, tests.base) : undefined, // git diff <this> HEAD -- <test_paths> = edits since approval
    unapproved_test_edits: () => approving ? unapproved(recs) : undefined,
    untrusted_bot_output: () => watch && (step === 'triage' || open?.type === 'triage') ? { failed: watch.failed, findings: watch.findings } : undefined,
    map: () => plan?.map,
    open_stuck: () => pendingStuck(recs),
    earlier_decisions: () => recs.filter(r => r.type === 'decision').map(d => `${d.action ?? (d.approved ? 'approved' : 'rejected')}: ${d.reason}`),
    earlier_findings: () => {
      const reviews = recs.filter(r => r.type === 'review' && r.findings.length)
      return reviews.map((r, i) => (i === reviews.length - 1 ? { head: r.head, findings: r.findings } : olderReview(r)))
    },
    triages: () => recs.filter(r => r.type === 'triage'),
    changes: () => last(recs, 'done')?.changes,
    gates: () => recs.filter(r => r.type === 'gate' && r.head === head()),
    probe: () => plan?.probe,
  }
}
const mapOk = map => Array.isArray(map) && map.every(e => str(e?.file) && (e.lines === undefined || str(e.lines))
  && (e.functions === undefined || (Array.isArray(e.functions) && e.functions.every(str))))
const probeOk = p => str(p?.build_base) && str(p?.command) && Number.isInteger(p?.timeout_seconds) && p.timeout_seconds >= 1 && p.timeout_seconds <= 60
if (!Object.hasOwn(commands, cmd ?? '')) refuse(`unknown command; one of: ${Object.keys(commands).join(' ')}`)
commands[cmd]()
console.log(JSON.stringify(summary(), null, 1))
