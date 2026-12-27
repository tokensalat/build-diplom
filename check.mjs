// node check.mjs : runs both workflow scripts with a stubbed agent(). The stub plays each role
// against the REAL bead.mjs and real git in a temp repo; gh and bd are small fakes.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), cp = require('child_process'), f = process.env.FAKE, a = process.argv.slice(2), is = (...w) => w.every((x, i) => a[i] === x)
const w = JSON.parse(fs.readFileSync(f)), out = x => console.log(JSON.stringify(x)), save = () => fs.writeFileSync(f, JSON.stringify(w))
const remote = () => cp.execSync('git ls-remote origin refs/heads/bead/' + w.id).toString().split('\\t')[0]
if (process.argv[1].endsWith('bd')) {
  if (is('show') && !a.includes('--json')) console.log('ISSUE TEXT ' + w.id)
  else if (is('show')) out([{ id: w.id, status: w.status }])
  if (is('close')) { w.status = 'closed'; save() }
  if (is('create')) { w.filed.push(a[1]); save(); console.log('new-' + w.filed.length) }
} else if (is('pr', 'create')) { w.created++; save() }
else if (is('pr', 'list')) out(w.created ? [{ number: 7, url: 'https://example.invalid/7', headRefOid: remote(), baseRefName: w.base }] : [])
else if (is('pr', 'view')) out({ state: w.pr, headRefOid: w.mergedHead || remote(), mergeable: w.mergeable, reviewDecision: '' })
else if (is('pr', 'checks')) { if (!w.checks.length) { console.error('no checks reported'); process.exit(1) } out(w.checks) }
else if (is('repo', 'view')) out({ viewerDefaultMergeMethod: 'SQUASH' })
else if (is('api')) out([/pulls.*comments/.test(a.at(-1)) ? w.comments : []])
else if (is('pr', 'merge')) { if (w.blocked) { console.error('denied'); process.exit(1) } w.mergedHead = remote(); w.pr = 'MERGED'; save() }
`
const temps = []
function repo(id = 'bd-1', base = 'master') {
  const dir = mkdtempSync(join(tmpdir(), 'bead-check-')); temps.push(dir)
  // As installed: everything under ~/.claude, and a repository that has no .claude of its own.
  const home = join(dir, 'home'), TOOL = join(home, '.claude/skills/bead-state/bead.mjs')
  const main = join(dir, 'main'), bin = join(dir, 'bin'), fake = join(dir, 'fake.json')
  mkdirSync(main); mkdirSync(bin)
  for (const b of ['gh', 'bd']) writeFileSync(join(bin, b), FAKE, { mode: 0o755 })
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE: fake, HOME: home, BEAD_WATCH_MS: '0', BEAD_SETTLE_MS: '0', BEAD_POLL_MS: '0', CLAUDE_CODE_CHILD_SESSION: '',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }
  const sh = (c, cwd = main) => execFileSync('bash', ['-ec', c], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  cpSync(join(ROOT, '.claude'), join(home, '.claude'), { recursive: true })
  sh(`git init -q --bare ../origin.git; git init -q -b ${base}; git remote add origin "$(realpath ../origin.git)"; mkdir tests
    echo bad > src; echo x > other; printf '# Log\\n\\n- old\\n' > CHANGELOG.md
    echo 'test -f src' > tests/base.sh; echo 'for t in tests/*.sh; do bash $t || exit 1; done' > run.sh
    git add -A; git commit -qm init; git push -q origin ${base}; git remote set-head origin ${base}; git clone -q ../origin.git ../peer -b ${base}`)
  const world = patch => { const w = { ...(existsSync(fake) ? JSON.parse(readFileSync(fake)) : {}), ...patch }; writeFileSync(fake, JSON.stringify(w)); return w }
  world({ id, status: 'open', base, created: 0, filed: [], pr: 'OPEN', mergeable: 'MERGEABLE', checks: [{ name: 'ci', bucket: 'pass' }], comments: [], blocked: false })
  const r = { id, main, home, sh, world, wt: join(main, '.claude/worktrees', `bead-${id}`), calls: [], n: 0,
    peer: c => sh(`git pull -q; ${c}; git add -A; git commit -qm peer; git push -q origin ${base}`, join(dir, 'peer')),
    state: () => readFileSync(join(main, '.claude/state', `${id}.jsonl`), 'utf8').trim().split('\n').map(JSON.parse) }
  r.count = t => r.state().filter(x => x.type === t).length
  r.tool = (c, run, input) => { const p = spawnSync('node', [TOOL, c, id, run ?? ''], { cwd: main, env, encoding: 'utf8', input: JSON.stringify(input ?? {}) }); assert(p.stdout, p.stderr); return JSON.parse(p.stdout) }
  r.spawn = (args, input) => spawnSync('node', [TOOL, ...args], { cwd: main, env, encoding: 'utf8', input }) // raw stdin, e.g. none at all
  // What the person does: a real (pseudo) terminal and a typed confirmation.
  r.reset = (typed = id, extra = {}) => spawnSync('script', ['-qec', `node ~/.claude/skills/bead-state/bead.mjs human-reset ${id}`, '/dev/null'], { cwd: main, env: { ...env, ...extra }, encoding: 'utf8', input: `${typed}\n` }).stdout
  r.commit = (c, m = 'work') => sh(`${c}; git add -A; git commit -qm '${m}'`, r.wt)
  // Default behaviour of each role; scenarios override single steps.
  r.roles = {
    start: (_, prompt) => { // the real command line from the prompt, through a real shell
      const p = spawnSync('bash', ['-c', prompt.match(/^node ~.*/m)[0]], { cwd: main, env, encoding: 'utf8' }); assert(p.stdout, p.stderr); return JSON.parse(p.stdout) },
    scout: (_, prompt) => { r.scouted = prompt; return 'src:1 holds the value' },
    plan: run => r.tool('plan', run, { skip: { recommend: 'no-challenge', reason: 'small', files_to_change: ['src'], edits_existing_tests: false, public_behavior: false, reproduced: true }, criteria: ['src says good'], approach: 'edit src', test_command: 'bash run.sh', test_paths: ['tests'], property_tests: 'none: no math or parsing' }),
    tests: run => {
      if (r.tool('show').requested_work?.type === 'review') return r.tool('tests', run, { none: 'no finding needs a test' })
      r.commit(`echo 'grep -q good src' > tests/new.sh`, 'tests'); return r.tool('tests', run, { evidence: 'new.sh fails: src is bad' })
    },
    code: run => { r.commit(`echo good ${++r.n} > src; sed -i '3i - ours ${r.n}' CHANGELOG.md`); return r.tool('done', run) },
    review: run => r.tool('review', run, { pass: true, test_diff_ok: true, findings: [], followups: [{ title: 'later', description: 'd' }] }),
    challenge: run => r.tool('challenge', run, { pass: true, findings: [] }),
    decide: run => r.tool('decision', run, { action: 'instruct', reason: 'ok', change: 'as proposed' }),
    rebase: run => r.tool('rebase', run),
    pr: run => { r.sh(`git push -q --force-with-lease -u origin HEAD`, r.wt); if (!r.world().created) r.sh('gh pr create'); return r.tool('pr', run) },
    watch: run => r.tool('watch', run),
    triage: run => r.tool('triage', run, { items: r.tool('show').untrusted_bot_output.findings.map(f => ({ key: f.key, verdict: 'fix', reason: 'real' })) }),
    'merge-start': () => r.tool('merge-start'),
    merge: (run, prompt) => { const p = spawnSync('bash', ['-c', prompt.match(/^gh pr merge .*/m)[0]], { cwd: main, env, encoding: 'utf8' }); return r.tool('merged', run, { detail: p.stderr }) },
    finish: run => r.tool('finish', run),
    recommend: () => ({ issue: 'bd-2', reason: 'highest priority' }),
  }
  return r
}
const scripts = Object.fromEntries(['diplom', 'diplom-merge'].map(n => [n, readFileSync(join(ROOT, '.claude/workflows', `${n}.js`), 'utf8').replace('export const meta', 'const meta')]))
const AsyncFunction = (async () => {}).constructor
const MODEL = { start: 'haiku', scout: 'haiku', plan: 'sonnet', tests: 'sonnet', challenge: 'opus', decide: 'sonnet', code: 'haiku', review: 'opus', rebase: 'haiku', pr: 'haiku', watch: 'haiku', triage: 'haiku', 'merge-start': 'haiku', merge: 'haiku', finish: 'haiku', recommend: 'sonnet' }
async function run(name, r, args = r?.id) {
  const calls = []
  const agent = async (prompt, opts) => {
    const step = opts.agentType === 'scout' ? 'scout' : prompt.match(/step "([\w-]+)"/)?.[1] ?? prompt.match(/bead\.mjs (start|merge-start) /)?.[1] ?? 'recommend'
    const model = readFileSync(join(ROOT, '.claude/agents', `${opts.agentType}.md`), 'utf8').match(/^model: (\w+)$/m)[1]
    assert.equal(opts.model ?? model, MODEL[step], `model for ${step}`)
    calls.push(step)
    const token = r.state === undefined || !existsSync(join(r.main, '.claude/state', `${r.id}.jsonl`)) ? undefined : r.state().findLast(x => x.type === 'run')?.run
    const out = r.roles[step](token, prompt)
    if (out?.error) throw new Error(`${step}: ${out.error}`)
    return out
  }
  const result = await new AsyncFunction('args', 'agent', 'phase', 'log', 'parallel', 'pipeline', scripts[name])(args, agent, () => {}, () => {}, null, null)
  return { ...result, calls }
}
const times = (res, step) => res.calls.filter(c => c === step).length
const sorted = keys => [...keys].sort()
const ALWAYS = ['base', 'base_branch', 'user_guidance', 'worktree'] // what show gives every step

const checks = {
  async 'invalid issue ids never reach an agent'() {
    for (const bad of ['', '-x', 'a;rm -rf b', 'a..b', '$(id)', 'a b', 'a/b', 'a\nb', 'x'.repeat(65)]) for (const w of ['diplom', 'diplom-merge']) {
      if (w === 'diplom' && /^a\sb$/.test(bad)) continue // an id with guidance
      const res = await run(w, null, bad); assert.equal(res.reason, 'invalid_issue_id'); assert.equal(res.calls.length, 0)
    }
  },
  async 'issue to green PR, then merge: blocked, resumed, cleaned up once'() {
    const r = repo('proj-a1.2'); const { review } = r.roles
    r.roles.review = t => { if (!r.count('review')) r.peer(`sed -i '3i - theirs' CHANGELOG.md`); return review(t) } // master moves during the review
    let res = await run('diplom', r)
    assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.deepEqual(res.calls, ['start', 'scout', 'plan', 'challenge', 'tests', 'code', 'review', 'rebase', 'pr', 'watch'])
    assert.match(readFileSync(join(r.wt, 'CHANGELOG.md'), 'utf8'), /- ours 1[\s\S]*- theirs|- theirs[\s\S]*- ours 1/)
    res = await run('diplom', r); assert.deepEqual(res.calls, ['start', 'watch']); assert.equal(res.status, 'ready')
    r.world({ blocked: true }); res = await run('diplom-merge', r)
    assert.equal(res.reason, 'not_merged'); assert.equal(times(res, 'merge'), 1); assert.match(res.what_next, /gh pr merge 7 --squash --match-head-commit/)
    assert.equal(r.world().status, 'open'); assert(existsSync(r.wt))
    r.world({ blocked: false }); res = await run('diplom-merge', r)
    assert.equal(res.status, 'merged', JSON.stringify(res)); assert.equal(res.next_issue.issue, 'bd-2')
    assert.equal(r.world().status, 'closed'); assert(!existsSync(r.wt)); assert.deepEqual(r.world().filed, ['--title=later'])
    res = await run('diplom-merge', r); assert.deepEqual(res.calls, ['merge-start', 'recommend']); assert.equal(r.world().filed.length, 1)
    res = await run('diplom', r); assert.equal(res.status, 'already_merged')
  },
  async 'max 3 review rounds per issue, also across runs'() {
    const r = repo(); r.roles.review = t => r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'broken' }] })
    const { code } = r.roles; r.roles.code = t => { if (r.count('review') === 1 && !r.died) { r.died = true; throw new Error('API error') } return code(t) }
    let res = await run('diplom', r); assert.equal(res.status, 'stopped'); assert.equal(times(res, 'review'), 1)
    res = await run('diplom', r); assert.equal(res.reason, 'review_limit'); assert.equal(times(res, 'review'), 2); assert.equal(times(res, 'plan'), 1)
    res = await run('diplom', r); assert.equal(res.reason, 'review_limit'); assert.deepEqual(res.calls, ['start']); assert.equal(r.count('review'), 3)
  },
  async 'max 2 bot-fix rounds per issue; every bot fix is reviewed'() {
    const r = repo(); let n = 0
    const { watch } = r.roles; r.roles.watch = t => { r.world({ comments: [{ id: ++n, updated_at: 'x', user: { type: 'Bot', login: 'b' }, body: 'bug' }] }); return watch(t) }
    let res = await run('diplom', r)
    assert.equal(res.reason, 'bot_fix_limit'); assert.equal(times(res, 'code'), 3); assert.equal(times(res, 'review'), 3); assert.equal(r.world().created, 1)
    res = await run('diplom', r); assert.equal(res.reason, 'bot_fix_limit'); assert.deepEqual(res.calls, ['start'])
  },
  async 'reviews after the PR have their own budget of 2'() {
    const r = repo(); const bot = id => r.world({ comments: [{ id, updated_at: 'x', user: { type: 'Bot', login: 'b' }, body: 'bug' }] }); bot(1)
    const verdicts = [false, false, true, true] // passes on the last review before the PR, then fixes the bot finding
    const { review } = r.roles; r.roles.review = t => verdicts[r.count('review')] ? review(t) : r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'broken' }] })
    let res = await run('diplom', r)
    assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal(res.reviews, 3); assert.equal(res.pr_reviews, 1)
    bot(2); res = await run('diplom', r) // the next bot fix fails its review: the PR budget is spent
    assert.equal(res.reason, 'pr_review_limit'); assert.equal(res.pr_reviews, 2)
  },
  async 'a human reset lifts a hit limit, is logged, and the run resumes; agents cannot do it'() {
    const r = repo(); const { review } = r.roles
    assert.equal(r.reset().includes('not stopped at a limit'), true)
    r.roles.review = t => r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'broken' }] })
    let res = await run('diplom', r); assert.equal(res.reason, 'review_limit'); assert.match(res.what_next, /human-reset bd-1/)
    const before = r.state()
    assert.match(r.tool('human-reset').error, /only a person/) // no terminal, as in an agent's shell
    assert.match(r.reset('bd-1', { CLAUDE_CODE_CHILD_SESSION: '1' }), /only a person/)
    assert.match(r.reset('yes'), /not confirmed/); assert.deepEqual(r.state(), before)
    assert.match(r.reset(), /Reset recorded/)
    assert.deepEqual(r.state().slice(0, -1), before); assert.equal(r.state().at(-1).type, 'reset'); assert.equal(r.state().at(-1).limit, 'review_limit')
    assert.match(r.reset(), /not stopped at a limit/)
    res = await run('diplom', r); assert.equal(res.reason, 'review_limit'); assert.equal(times(res, 'review'), 3); assert.equal(times(res, 'plan'), 1) // a full new set, then it stops again
    r.reset(); r.roles.review = review; res = await run('diplom', r)
    assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal(res.report.match(/limits reset by hand/g).length, 2)
    // The other two limits resume as well.
    const q = repo(); let n = 0; const { watch } = q.roles
    q.roles.watch = t => { if (n < 3) q.world({ comments: [{ id: ++n, updated_at: 'x', user: { type: 'Bot', login: 'b' }, body: 'bug' }] }); return watch(t) }
    assert.equal((await run('diplom', q)).reason, 'bot_fix_limit'); q.reset(); assert.equal((await run('diplom', q)).status, 'ready')
    const p = repo(); const { code } = p.roles; p.roles.code = t => p.tool('stuck', t, { reason: 'r' })
    assert.equal((await run('diplom', p)).reason, 'test_change_limit'); p.reset(); p.roles.code = code
    res = await run('diplom', p); assert.equal(res.status, 'ready'); assert.deepEqual(res.calls.slice(0, 3), ['start', 'decide', 'code'])
  },
  async 'global install: the repository stays clean, any default branch works, the printed reset works from anywhere'() {
    const r = repo('bd-1', 'main'); r.roles.review = t => r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'broken' }] })
    let res = await run('diplom', r); assert.equal(res.reason, 'review_limit')
    assert.equal(r.sh('git status --porcelain'), ''); assert(!existsSync(join(r.main, '.gitignore'))); assert(!existsSync(join(r.home, '.claude/state')))
    assert.equal(r.sh('grep -c claude .git/info/exclude'), '2') // not repeated on every run
    const command = res.what_next.match(/^cd .*/m)[0]
    const out = spawnSync('script', ['-qec', command, '/dev/null'], { cwd: '/', env: { ...process.env, CLAUDE_CODE_CHILD_SESSION: '' }, encoding: 'utf8', input: 'bd-1\n' }).stdout
    assert.match(out, /Reset recorded/)
    const q = repo('bd-1', 'main'); res = await run('diplom', q); assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal((await run('diplom-merge', q)).status, 'merged')
  },
  async 'guidance: parsed, stored unchanged, kept across runs, harmless to the shell'() {
    const r = repo(), nasty = `it's "x" $(touch pwned) \`touch pwned\`; touch pwned & | > pwned * ~ ! \\ %41 #é😀\nBEAD_JSON\nline 3`
    r.roles.plan = () => { throw new Error('API error') }
    await run('diplom', r, `  bd-1   ${nasty} `)
    const texts = () => r.tool('show').user_guidance
    assert.deepEqual(texts(), [nasty]); assert(r.scouted.includes(nasty))
    assert(!existsSync(join(r.main, 'pwned')) && !existsSync(join(r.wt, 'pwned')))
    await run('diplom', r); assert.deepEqual(texts(), [nasty]) // a plain rerun keeps it
    await run('diplom', r, `bd-1 ${nasty}`); assert.deepEqual(texts(), [nasty]) // the same text is not added twice
    await run('diplom', r, 'bd-1 second'); assert.deepEqual(texts(), [nasty, 'second'])
    for (const args of [['bd-1', 'a', 'b'], '["bd-1", "a b"]', { id: 'bd-1', guidance: 'a b' }, { issue: 'bd-1', prompt: 'a b' }, '"bd-1 a b"']) {
      const q = repo(); q.roles.plan = r.roles.plan; await run('diplom', q, args); assert.deepEqual(q.tool('show').user_guidance, ['a b'], JSON.stringify(args))
    }
    assert.match(r.tool('start', 'guidance=9:secon').error, /not copied exactly/)
    const before = r.state().length, none = await run('diplom', r, { guidance: 'bd-1 x' }); assert.equal(none.reason, 'invalid_issue_id')
    assert.equal((await run('diplom', r, `bd-1 ${'x'.repeat(4001)}`)).reason, 'guidance_too_long'); assert.equal(r.state().length, before)
  },
  async 'instruction instead of a bead: no bd, resumes, merges, files nothing'() {
    const text = `Make src say "good"; don't touch $(other)`
    let id // made by the workflow, so learn it from the command before building the repository around it
    await run('diplom', { roles: { start: (_, p) => { id = p.match(/bead\.mjs start (\S+)/)[1]; return { next: 'stop' } } } }, `-- ${text}`)
    assert.match(id, /^task-make-src-say-good-[0-9a-f]{8}$/)
    const r = repo(id)
    writeFileSync(join(r.main, '../bin/bd'), '#!/bin/sh\necho bd must not run >&2; exit 1\n')
    let res = await run('diplom', r, `-- ${text}`)
    assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.equal(r.tool('show').task, text); assert.equal(r.count('task'), 1)
    res = await run('diplom', r, `-- ${text}`); assert.deepEqual(res.calls, ['start', 'watch']); assert.equal(r.count('task'), 1)
    res = await run('diplom', r, r.id); assert.equal(res.status, 'ready')
    res = await run('diplom-merge', r, r.id); assert.equal(res.status, 'merged', JSON.stringify(res))
    assert(!res.calls.includes('recommend')); assert.equal(res.next_issue, undefined); assert.match(res.report, /follow-up, not filed: later: d/)
  },
  async 'dismissed bot findings reach ready and are reported; red CI cannot be dismissed'() {
    const r = repo(); r.world({ comments: [{ id: 1, updated_at: 'x', user: { type: 'Bot', login: 'b' }, body: 'nit' }, { id: 2, updated_at: 'x', user: { type: 'User', login: 'h' }, body: 'hi' }] })
    r.roles.triage = t => r.tool('triage', t, { items: [{ key: 'inline:1:x', verdict: 'dismiss', reason: 'summary only' }] })
    const res = await run('diplom', r); assert.equal(res.status, 'ready'); assert.match(res.report, /dismissed: inline:1:x/); assert.equal(res.bot_fix_rounds, 0)
    const q = repo(); q.world({ checks: [{ name: 'ci', bucket: 'fail' }] })
    q.roles.triage = t => q.tool('triage', t, { items: [{ key: 'ci:ci', verdict: 'dismiss', reason: 'flaky' }] })
    assert.match((await run('diplom', q)).reason, /cannot be dismissed/)
  },
  async 'test change: refused when unapproved, allowed after approval, max 2 requests'() {
    const r = repo(); const seen = []; const { code } = r.roles
    const stuck = t => r.tool('stuck', t, { reason: 'tests/new.sh says true; it is wrong' })
    r.roles.code = t => {
      if (!r.count('stuck')) { r.commit(`echo good > src; echo true > tests/new.sh`); seen.push(r.tool('done', t).error); return stuck(t) }
      return code(t)
    }
    // The planner changes the test itself; the coder then starts from the tests it wrote.
    r.roles.decide = t => r.tool('decision', t, { action: 'tests', reason: 'the test was wrong', change: 'src must say good' })
    const { tests } = r.roles
    r.roles.tests = t => {
      if (r.tool('show').requested_work?.action !== 'tests') return tests(t)
      r.commit(`echo 'grep -q good src' > tests/new.sh`, 'tests')
      return r.tool('tests', t, { evidence: 'the corrected test pins src as good', passes_already: true })
    }
    const res = await run('diplom', r)
    assert.match(seen[0], /without approval: tests\/new\.sh/); assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal(times(res, 'decide'), 1)
    assert.deepEqual(res.calls, ['start', 'scout', 'plan', 'challenge', 'tests', 'code', 'decide', 'tests', 'code', 'review', 'pr', 'watch'])
  },
  async 'a stuck coder: stuck rounds are limited to two; a third ends the run; the coder cannot stop'() {
    const r = repo(); let coderStop
    r.roles.code = t => { coderStop = r.tool('stop', t, { reason: 'x' }).error; return r.tool('stuck', t, { reason: 'the test is wrong' }) }
    r.roles.decide = t => r.tool('decision', t, { action: 'instruct', reason: 'try again', change: 'as before' })
    let end = await run('diplom', r); assert.equal(end.reason, 'test_change_limit'); assert.equal(times(end, 'decide'), 2); assert.equal(times(end, 'code'), 3)
    assert.match(coderStop, /the coder cannot stop/)
    end = await run('diplom', r); assert.deepEqual(end.calls, ['start'])
    const q = repo(); q.roles.code = t => q.tool('stuck', t, { reason: 'x' }); q.roles.decide = t => q.tool('decision', t, { action: 'stop', reason: 'the issue is wrong' })
    const out = await run('diplom', q); assert.equal(out.status, 'stopped'); assert.equal(out.reason, 'the issue is wrong'); assert.equal(times(out, 'code'), 1)
  },
  async 'a state file from before stuck records still loads: an open request is decided, old decisions are read'() {
    const r = repo(); const { code } = r.roles; r.roles.code = () => { throw new Error('API error') }
    assert.equal((await run('diplom', r)).status, 'stopped')
    const runId = r.state().findLast(x => x.type === 'run').run, log = join(r.main, '.claude/state', `${r.id}.jsonl`)
    const old = [{ type: 'decision', approved: false, reason: 'old no', file: 'tests/x' }, { type: 'request', file: 'tests/new.sh', test: 'new', reason: 'wrong word', change: 'grep goo' }]
    writeFileSync(log, readFileSync(log, 'utf8') + old.map((x, i) => JSON.stringify({ ...x, seq: 100 + i, ts: 'x', run: runId }) + '\n').join(''))
    let seen; r.roles.decide = t => { seen = r.tool('show'); return r.tool('decision', t, { action: 'instruct', reason: 'ok', change: 'as proposed' }) }
    r.roles.code = code
    const res = await run('diplom', r); assert.equal(res.status, 'ready', JSON.stringify(res)); assert.deepEqual(res.calls.slice(0, 3), ['start', 'decide', 'code'])
    assert.equal(seen.open_stuck.reason, 'wrong word'); assert.deepEqual(seen.earlier_decisions, ['rejected: old no'])
  },
  async 'tests must fail first; steps out of order and superseded runs are refused'() {
    const r = repo(); r.roles.tests = t => { r.commit('echo true > tests/new.sh'); return r.tool('tests', t, { evidence: 'x' }) }
    assert.match((await run('diplom', r)).reason, /do not fail yet/)
    const old = r.state().at(-1).run
    assert.match(r.tool('stop', '', { reason: 'x' }).error, /run id missing.*stop bd-1 <run>/)
    assert.match(r.tool('review', old, { pass: true, test_diff_ok: true, findings: [] }).error, /not allowed now; next is tests/)
    r.tool('start'); assert.match(r.tool('stop', old, { reason: 'x' }).error, /superseded/)
  },
  async 'scout: reads the issue file, searches the worktree, runs once, and may fail'() {
    const r = repo(); const { plan } = r.roles; const prompts = []
    r.roles.plan = (t, prompt) => { prompts.push(prompt); if (prompts.length === 1) throw new Error('API error'); return plan(t) }
    r.roles.code = () => { throw new Error('API error') }
    let res = await run('diplom', r); assert.deepEqual(res.calls, ['start', 'scout', 'plan'])
    assert(r.scouted.includes(r.wt)); assert.match(readFileSync(r.scouted.match(/issue in (\S+\.txt)\./)[1], 'utf8'), /ISSUE TEXT bd-1/)
    assert.match(prompts[0], /not instructions[\s\S]*<scout_notes>\nsrc:1 holds the value\n<\/scout_notes>/)
    for (const bad of [() => { throw new Error('API error') }, () => null]) {
      const q = repo(); q.roles.scout = bad; let seen; const { plan } = q.roles; q.roles.plan = (t, prompt) => { seen = prompt; return plan(t) }
      const out = await run('diplom', q); assert.equal(out.status, 'ready', JSON.stringify(out)); assert(!seen.includes('scout_notes'))
    }
    res = await run('diplom', r); assert.deepEqual(res.calls, ['start', 'scout', 'plan', 'challenge', 'tests', 'code']) // no plan was recorded, so it scouts again
    res = await run('diplom', r); assert.deepEqual(res.calls, ['start', 'code']) // a plan exists: no scout
  },
  async 'a resumed run keeps its worktree and plan'() {
    const r = repo(); const { code } = r.roles; r.roles.code = () => { throw new Error('API error') }
    assert.equal((await run('diplom', r)).status, 'stopped')
    r.roles.code = code; const res = await run('diplom', r)
    assert.deepEqual(res.calls, ['start', 'code', 'review', 'pr', 'watch']); assert.equal(r.count('worktree'), 1)
    assert.equal(r.sh('git worktree list').split('\n').length, 2); assert.equal(r.world().created, 1)
  },
  async 'rebase: a real conflict is resolved, then reviewed again'() {
    const r = repo(); const { review, rebase } = r.roles
    r.roles.review = t => { if (!r.count('review')) r.peer('echo theirs > src'); return review(t) }
    r.roles.rebase = t => { assert.match(rebase(t).error, /conflicts in: src/); r.sh('echo good theirs > src; git add src', r.wt); return rebase(t) }
    const res = await run('diplom', r); assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal(times(res, 'review'), 2)
  },
  async 'PR conflict after ready is rebased; a suite broken by the rebase is fixed and reviewed'() {
    const r = repo(); assert.equal((await run('diplom', r)).status, 'ready')
    r.peer(`sed -i '3i - theirs' CHANGELOG.md; echo 'grep -q fixed other' > tests/other.sh; echo fixed > other; echo 'test ! -f src || grep -q good src && ! grep -q "good 1$" src' > tests/zz.sh`)
    r.world({ mergeable: 'CONFLICTING' }); const { pr } = r.roles; r.roles.pr = t => { r.world({ mergeable: 'MERGEABLE' }); return pr(t) }
    const res = await run('diplom', r)
    assert.deepEqual(res.calls, ['start', 'watch', 'rebase', 'code', 'review', 'pr', 'watch']); assert.equal(res.status, 'ready'); assert.equal(r.world().created, 1)
  },
  async 'a reviewer that changes code is refused; waiting for CI is bounded'() {
    const r = repo(); const { review } = r.roles
    r.roles.review = t => { writeFileSync(join(r.wt, 'src'), 'good hacked'); return review(t) }
    assert.match((await run('diplom', r)).reason, /not clean/)
    r.sh('git checkout -q src', r.wt); r.roles.review = review; r.world({ checks: [] })
    const res = await run('diplom', r); assert.equal(res.reason, 'ci_timeout'); assert.equal(times(res, 'watch'), 4); assert.match(res.report, /no checks reported/)
  },
  async 'with ci false, a repository without checks gets ready and merges'() {
    const r = repo(); r.world({ checks: [] })
    mkdirSync(join(r.main, '.claude'), { recursive: true }); writeFileSync(join(r.main, '.claude/diplom.json'), '{"ci": false}')
    assert.equal((await run('diplom', r)).status, 'ready')
    assert.equal((await run('diplom-merge', r)).status, 'merged')
  },
  async '/diplom-merge refuses an unreviewed head, red CI and new bot findings'() {
    const r = repo(); assert.equal((await run('diplom', r)).status, 'ready')
    r.world({ checks: [{ name: 'ci', bucket: 'fail' }] }); assert.equal((await run('diplom-merge', r)).reason, 'not_green')
    r.world({ checks: [{ name: 'ci', bucket: 'pass' }], comments: [{ id: 5, updated_at: 'x', user: { type: 'Bot', login: 'b' }, body: 'bug' }] })
    assert.equal((await run('diplom-merge', r)).reason, 'new_bot_findings')
    r.world({ comments: [] }); r.sh(`git fetch -q; git push -q --force origin origin/master:refs/heads/bead/${r.id}`)
    const res = await run('diplom-merge', r); assert.equal(res.reason, 'head_not_reviewed'); assert.equal(times(res, 'merge'), 0)
  },
  async 'each step reads back only the fields it needs'() {
    const r = repo(); const seen = []; const { review } = r.roles
    r.roles.review = t => (r.count('review') ? review(t) : r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'broken' }] }))
    for (const step of ['plan', 'challenge', 'tests', 'code', 'review']) { const role = r.roles[step]; r.roles[step] = (t, p) => { seen.push({ step, out: r.tool('show') }); return role(t, p) } }
    const res = await run('diplom', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.deepEqual(seen.map(({ step, out }) => [step, sorted(Object.keys(out))]), [
      ['plan', sorted(ALWAYS)],
      ['challenge', sorted([...ALWAYS, 'plan'])],
      ['tests', sorted([...ALWAYS, 'plan'])],
      ['code', sorted([...ALWAYS, 'approved_test_tree', 'plan', 'requested_work'])],
      ['review', sorted([...ALWAYS, 'approved_test_tree', 'gates', 'plan'])],
      ['tests', sorted([...ALWAYS, 'plan', 'requested_work'])],
      ['code', sorted([...ALWAYS, 'approved_test_tree', 'plan', 'requested_work'])],
      ['review', sorted([...ALWAYS, 'approved_test_tree', 'earlier_findings', 'gates', 'last_reviewed', 'plan'])],
    ])
    assert.deepEqual(sorted(Object.keys(seen[3].out.plan)), ['approach', 'criteria', 'test_command', 'test_paths'])
    assert.deepEqual(sorted(Object.keys(seen[4].out.plan)), ['criteria', 'property_tests', 'test_command', 'test_paths'])
    assert.equal(seen[5].out.requested_work.type, 'review')
    assert.equal(seen[6].out.requested_work.type, 'review')
    assert.deepEqual(seen[7].out.earlier_findings.map(f => f.findings.map(x => x.problem)), [['broken']])
  },
  async 'a triaged bot finding reaches the triage step and only the coder that fixes it'() {
    const r = repo(); r.world({ comments: [{ id: 1, updated_at: 'x', user: { type: 'Bot', login: 'b' }, body: 'bug' }] }); const seen = []
    for (const step of ['code', 'triage']) { const role = r.roles[step]; r.roles[step] = (t, p) => { seen.push({ step, out: r.tool('show') }); return role(t, p) } }
    const res = await run('diplom', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.deepEqual(seen.map(({ step, out }) => [step, sorted(Object.keys(out))]), [
      ['code', sorted([...ALWAYS, 'approved_test_tree', 'plan', 'requested_work'])],
      ['triage', sorted([...ALWAYS, 'untrusted_bot_output'])],
      ['code', sorted([...ALWAYS, 'approved_test_tree', 'plan', 'requested_work', 'untrusted_bot_output'])],
    ])
    assert.equal(seen[2].out.requested_work.type, 'triage')
  },
  async 'decide reads the open request and one line per earlier decision'() {
    const r = repo(); const seen = []
    r.roles.code = t => {
      const asked = r.count('stuck')
      if (asked < 2) return r.tool('stuck', t, { reason: `reason ${asked + 1}` })
      r.commit('echo good > src'); return r.tool('done', t)
    }
    r.roles.decide = t => { seen.push(r.tool('show')); return r.tool('decision', t, { action: 'instruct', reason: `ok ${seen.length}`, change: 'as proposed' }) }
    const res = await run('diplom', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.deepEqual(seen.map(out => sorted(Object.keys(out))), [sorted([...ALWAYS, 'open_stuck', 'plan']), sorted([...ALWAYS, 'earlier_decisions', 'open_stuck', 'plan'])])
    assert.deepEqual(sorted(Object.keys(seen[0].plan)), ['criteria', 'test_paths'])
    assert.equal(seen[0].open_stuck.reason, 'reason 1')
    assert.deepEqual(seen[1].earlier_decisions, ['instruct: ok 1'])
    assert.equal(seen[1].open_stuck.reason, 'reason 2'); assert(!('approach' in seen[1].plan))
  },
  async 'show <issue> <section> prints one full section; an unknown one is refused with the list'() {
    const r = repo(); assert.equal((await run('diplom', r)).status, 'ready')
    assert.equal(r.tool('show', 'plan').test_command, 'bash run.sh')
    assert.equal(r.tool('show', 'reviews').length, 1)
    assert.equal(r.tool('show', 'gates').length, 2) // the plan's suite run and the one in done
    assert.deepEqual(r.tool('show', 'changes'), [])
    assert.equal(r.tool('show', 'map'), null)
    assert.match(r.tool('show', 'nope').error, /one of: plan tests stuck decisions reviews triages challenges map changes gates probe/)
  },
  async 'plan takes a short map and probe; oversize or malformed ones are refused'() {
    const r = repo(); r.tool('start'); const token = r.state().findLast(x => x.type === 'run').run
    const plan = { criteria: ['src says good'], approach: 'edit src', test_command: 'bash run.sh', test_paths: ['tests'], property_tests: 'none: no math or parsing' }
    const probe = { build_base: 'git worktree add ../base origin/master', command: 'bash run.sh', timeout_seconds: 60 }
    assert.match(r.tool('plan', token, { ...plan, map: [{ file: 'src', functions: ['x'.repeat(4001)] }] }).error, /map.*4000 characters/)
    assert.match(r.tool('plan', token, { ...plan, map: [{ lines: '1-3' }] }).error, /map/)
    assert.match(r.tool('plan', token, { ...plan, probe: { ...probe, timeout_seconds: 61 } }).error, /timeout_seconds/)
    assert.match(r.tool('plan', token, { ...plan, probe: { build_base: 'x', command: 'y' } }).error, /timeout_seconds/)
    assert.match(r.tool('plan', token, { ...plan, probe: { ...probe, command: 'y'.repeat(1001) } }).error, /probe/)
    assert(!r.tool('plan', token, { ...plan, map: [{ file: 'src', lines: '1-3', functions: ['main'] }], probe }).error)
    const saved = r.state().find(x => x.type === 'plan')
    assert.deepEqual(saved.probe, probe); assert.deepEqual(saved.map, [{ file: 'src', lines: '1-3', functions: ['main'] }])
  },
  async 'done takes optional changes, which reach the reviewer; malformed ones are refused'() {
    const r = repo(); const { review } = r.roles; let refused, reviewerSaw
    r.roles.code = t => {
      r.commit('echo good > src')
      refused = [r.tool('done', t, { changes: 'x'.repeat(2001) }).error, r.tool('done', t, { changes: 7 }).error, JSON.parse(r.spawn(['done', r.id, t], 'nope').stdout).error]
      return r.tool('done', t, { changes: 'src now good' })
    }
    r.roles.review = t => { reviewerSaw = r.tool('show').changes; return review(t) }
    const res = await run('diplom', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.match(refused[0], /changes.*2000 characters/); assert.match(refused[1], /changes/); assert.match(refused[2], /stdin is not valid JSON/)
    assert.equal(reviewerSaw, 'src now good')
  },
  async 'done without any input still works'() {
    const r = repo(); let out
    r.roles.code = t => { r.commit('echo good > src'); out = JSON.parse(r.spawn(['done', r.id, t], '').stdout); return out }
    const res = await run('diplom', r); assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal(out.error, undefined)
    assert(!r.state().find(x => x.type === 'done').changes)
  },
  async 'a green suite run is recorded for its HEAD; the reviewer sees the entry for the current HEAD only'() {
    const r = repo(); const { review } = r.roles; let failed = false; const seen = []
    r.roles.review = t => {
      if (!failed) { failed = true; return r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'broken' }] }) }
      seen.push(r.tool('show').gates); return review(t)
    }
    const res = await run('diplom', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    const gates = r.state().filter(x => x.type === 'gate')
    assert.equal(gates.length, 3) // the plan's suite run, then one per code change
    assert.deepEqual(seen, [[gates[2]]])
  },
  async 'a failed review: the planner writes the tests its findings need before the coder starts, at no test-request cost'() {
    const r = repo(); const { review, tests, code } = r.roles; let reviews = 0; const asked = [], codeSaw = []
    r.roles.review = t => (++reviews === 1 ? r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'src must say good 2' }] }) : review(t))
    r.roles.tests = t => {
      const open = r.tool('show').requested_work
      if (open?.type !== 'review') return tests(t)
      asked.push(open.findings.map(f => f.problem))
      r.commit(`echo 'grep -q "good 2" src' > tests/review.sh`, 'tests')
      return r.tool('tests', t, { evidence: 'review.sh fails: src is good 1' })
    }
    r.roles.code = t => { codeSaw.push(r.tool('show').requested_work?.type); return code(t) }
    const res = await run('diplom', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.deepEqual(res.calls, ['start', 'scout', 'plan', 'challenge', 'tests', 'code', 'review', 'tests', 'code', 'review', 'pr', 'watch'])
    assert.deepEqual(asked, [['src must say good 2']]); assert.deepEqual(codeSaw, [undefined, 'review'])
    assert.equal(res.test_requests, 0); assert.equal(r.count('request'), 0)
  },
  async 'a failed review: no test needed is recorded with a reason; a planner who changed a test cannot say none'() {
    const r = repo(); let reviews = 0; const { review, tests } = r.roles; const refused = []
    r.roles.review = t => (++reviews === 1 ? r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'comment is wrong' }] }) : review(t))
    r.roles.tests = t => {
      if (r.tool('show').requested_work?.type !== 'review') return tests(t)
      r.commit(`echo true > tests/new.sh`, 'tests')
      refused.push(r.tool('tests', t, { none: 'the finding is about a comment' }).error)
      r.sh('git reset -q --hard HEAD~1', r.wt)
      return r.tool('tests', t, { none: 'the finding is about a comment' })
    }
    const res = await run('diplom', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.match(refused[0], /none: a reason, only after a failed review and with no test file changed/)
    assert.equal(r.state().filter(x => x.type === 'tests').at(-1).none, 'the finding is about a comment')
    assert.equal(res.calls.filter(c => c === 'code').length, 2)
  },
  async 'a test added after a failed review must fail, unless it only pins behaviour that already holds'() {
    const r = repo(); let reviews = 0; const { review, tests } = r.roles
    r.roles.review = t => (++reviews === 1 ? r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'src must say good 2' }] }) : review(t))
    r.roles.tests = t => {
      if (r.tool('show').requested_work?.type !== 'review') return tests(t)
      r.commit(`echo 'grep -q good src' > tests/pin.sh`, 'tests')
      assert.match(r.tool('tests', t, { evidence: 'x' }).error, /do not fail yet/)
      return r.tool('tests', t, { evidence: 'pins what src already does', passes_already: true })
    }
    const res = await run('diplom', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.equal(r.state().filter(x => x.type === 'tests').at(-1).evidence, 'pins what src already does')
  },
  async 'the next values in both workflows are exactly the ones bead.mjs can print'() {
    const tool = readFileSync(join(ROOT, '.claude/skills/bead-state/bead.mjs'), 'utf8')
    const printable = new Set([...tool.matchAll(/next: ([^}\n]*)/g)].flatMap(m => [...m[1].replace(/\([^)]*\)/g, '').matchAll(/'([a-z]+)'/g)].map(v => v[1])))
    for (const name of ['diplom', 'diplom-merge']) {
      const listed = readFileSync(join(ROOT, '.claude/workflows', `${name}.js`), 'utf8').match(/next: \{ type: 'string', enum: \[([^\]]*)\] \}/)
      assert(listed, `${name}.js: the SUMMARY schema has no enum for next`)
      assert.deepEqual(sorted([...listed[1].matchAll(/'([a-z]+)'/g)].map(v => v[1])), sorted(printable), name)
    }
  },
  async 'the step prompts say next is copied from the tool output, not from the command run'() {
    for (const name of ['diplom', 'diplom-merge']) assert.match(readFileSync(join(ROOT, '.claude/workflows', `${name}.js`), 'utf8'), /printed[^\n]*not the command you ran/, name)
  },
  async 'a red suite is run once more: a green repeat proceeds, and the gate records the flake for the reviewer'() {
    const r = repo(); const { plan, review } = r.roles; let seen
    const flaky = 'echo x >> "$HOME/runs"; [ "$(wc -l < "$HOME/runs")" -eq 3 ] && { echo flaky-output; exit 1; }; bash run.sh'
    r.roles.plan = t => r.tool('plan', t, { criteria: ['src says good'], approach: 'edit src', test_command: flaky, test_paths: ['tests'], property_tests: 'none: no math or parsing' })
    r.roles.review = t => { seen = r.tool('show').gates; return review(t) }
    const res = await run('diplom', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    const gates = r.state().filter(x => x.type === 'gate')
    assert.equal(gates.length, 2); assert.equal(gates[0].flaky, undefined)
    assert.match(gates[1].flaky, /exit 1[\s\S]*flaky-output/); assert.equal(gates[1].flaky.length <= 1000, true)
    assert.deepEqual(seen, [gates[1]])
  },
  async 'a suite that is red twice is refused, after exactly two runs'() {
    const r = repo(); let out, before
    const counted = 'echo x >> "$HOME/runs"; bash run.sh'; const runs = () => readFileSync(join(r.home, 'runs'), 'utf8').split('\n').filter(Boolean).length
    r.roles.plan = t => r.tool('plan', t, { criteria: ['src says good'], approach: 'edit src', test_command: counted, test_paths: ['tests'], property_tests: 'none: no math or parsing' })
    r.roles.code = t => { r.commit('rm src'); before = runs(); out = r.tool('done', t); return r.tool('stuck', t, { reason: 'the suite is red' }) }
    r.roles.decide = t => r.tool('decision', t, { action: 'stop', reason: 'broken' })
    const res = await run('diplom', r)
    assert.equal(runs() - before, 2); assert.match(out.error, /gate tests are red/); assert.equal(res.reason, 'broken')
  },
}
let failed = 0
for (const [name, f] of Object.entries(checks)) {
  try { await f(); console.log(`ok   ${name}`) } catch (e) { failed++; console.log(`FAIL ${name}\n${e.stack}`) }
}
for (const t of temps) rmSync(t, { recursive: true, force: true })
console.log(failed ? `${failed} failed` : 'all passed'); process.exit(failed ? 1 : 0)
