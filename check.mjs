// node check.mjs : runs both workflow scripts with a stubbed agent(). The stub plays each role
// against the REAL bead.mjs and real git in a temp repo; bd is a small fake.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), f = process.env.FAKE, a = process.argv.slice(2), is = (...w) => w.every((x, i) => a[i] === x)
const w = JSON.parse(fs.readFileSync(f)), out = x => console.log(JSON.stringify(x)), save = () => fs.writeFileSync(f, JSON.stringify(w))
if (is('show') && !a.includes('--json')) console.log('ISSUE TEXT ' + w.id)
else if (is('show')) out([{ id: w.id, status: w.status, title: 'fix src' }])
if (is('close')) { w.status = 'closed'; save() }
if (is('create')) { w.filed.push(a[1]); save(); console.log('new-' + w.filed.length) }
`
const temps = []
// Logs its arguments; "pr list" answers with the pull request once one was created.
const FAKE_GH = `#!/usr/bin/env node
const fs = require('fs'), f = process.env.FAKE + '.gh', a = process.argv.slice(2)
const calls = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f)) : []
if (a[1] === 'create' || calls.some(c => c[1] === 'create')) console.log('https://github.com/o/r/pull/1')
fs.writeFileSync(f, JSON.stringify([...calls, a]))
`
function repo(id = 'bd-1', base = 'master') {
  const dir = mkdtempSync(join(tmpdir(), 'bead-check-')); temps.push(dir)
  // As installed: everything under ~/.claude, and a repository that has no .claude of its own.
  const home = join(dir, 'home'), TOOL = join(home, '.claude/skills/bead-state/bead.mjs')
  const main = join(dir, 'main'), bin = join(dir, 'bin'), fake = join(dir, 'fake.json')
  mkdirSync(main); mkdirSync(bin)
  writeFileSync(join(bin, 'bd'), FAKE, { mode: 0o755 })
  writeFileSync(join(bin, 'gh'), FAKE_GH, { mode: 0o755 })
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE: fake, HOME: home, CLAUDE_CODE_CHILD_SESSION: '',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }
  const sh = (c, cwd = main) => execFileSync('bash', ['-ec', c], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  cpSync(join(ROOT, '.claude'), join(home, '.claude'), { recursive: true, filter: f => !['state', 'worktrees'].some(d => f === join(ROOT, '.claude', d)) }) // this repo's own runs
  sh(`git init -q --bare ../origin.git; git init -q -b ${base}; git remote add origin "$(realpath ../origin.git)"; mkdir tests
    echo bad > src; echo x > other; printf '# Log\\n\\n- old\\n' > CHANGELOG.md
    echo 'test -f src' > tests/base.sh; echo 'for t in tests/*.sh; do bash $t || exit 1; done' > run.sh
    git add -A; git commit -qm init; git push -q origin ${base}; git remote set-head origin ${base}; git clone -q ../origin.git ../peer -b ${base}`)
  const world = patch => { const w = { ...(existsSync(fake) ? JSON.parse(readFileSync(fake)) : {}), ...patch }; writeFileSync(fake, JSON.stringify(w)); return w }
  world({ id, status: 'open', filed: [] })
  const r = { id, main, home, sh, world, wt: join(main, '.claude/worktrees', `bead-${id}`), calls: [], n: 0,
    peer: c => sh(`git pull -q; ${c}; git add -A; git commit -qm peer; git push -q origin ${base}`, join(dir, 'peer')),
    state: () => readFileSync(join(main, '.claude/state', `${id}.jsonl`), 'utf8').trim().split('\n').map(JSON.parse) }
  // The real command line from a prompt, through a real shell.
  const prompted = (prompt, re) => spawnSync('bash', ['-c', prompt.match(re)[0]], { cwd: main, env, encoding: 'utf8' })
  r.gh = () => existsSync(`${fake}.gh`) ? JSON.parse(readFileSync(`${fake}.gh`)) : []
  r.count = t => r.state().filter(x => x.type === t).length
  r.tool = (c, run, input) => { const p = spawnSync('node', [TOOL, c, id, run ?? ''], { cwd: main, env, encoding: 'utf8', input: JSON.stringify(input ?? {}) }); assert(p.stdout, p.stderr); return JSON.parse(p.stdout) }
  r.spawn = (args, input) => spawnSync('node', [TOOL, ...args], { cwd: main, env, encoding: 'utf8', input }) // raw stdin, e.g. none at all
  // What the person does: a real (pseudo) terminal and a typed confirmation.
  r.reset = (typed = id, extra = {}) => spawnSync('script', ['-qec', `node ~/.claude/skills/bead-state/bead.mjs human-reset ${id}`, '/dev/null'], { cwd: main, env: { ...env, ...extra }, encoding: 'utf8', input: `${typed}\n` }).stdout
  r.commit = (c, m = 'work') => sh(`${c}; git add -A; git commit -qm '${m}'`, r.wt)
  // Default behaviour of each role; scenarios override single steps.
  r.roles = {
    start: (_, prompt) => { const p = prompted(prompt, /^node ~.*/m); assert(p.stdout, p.stderr); return JSON.parse(p.stdout) },
    scout: (_, prompt) => { r.scouted = prompt; return { notes: 'src:1 holds the value', tiny: false } },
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
    options: () => r.options,
    'merge-start': (_, prompt) => { const p = prompted(prompt, /^node ~.*/m); assert(p.stdout, p.stderr); return JSON.parse(p.stdout) },
    merge: run => r.tool('merge', run),
    push: (_, prompt) => { const p = prompted(prompt, /^git push .*/m); return { pushed: p.status === 0, detail: p.stderr } },
    finish: run => r.tool('finish', run),
    recommend: () => ({ issue: 'bd-2', reason: 'highest priority' }),
    pr: (_, prompt) => {
      const out = JSON.parse(prompted(prompt, /node "[^"]+" pr \S+ \S+/).stdout)
      if (!out.push) return { url: '', detail: out.blocked ?? out.error }
      const bash = c => spawnSync('bash', ['-c', c], { cwd: main, env, encoding: 'utf8' })
      const pushed = bash(out.push); if (pushed.status) return { url: '', detail: pushed.stderr }
      return { url: bash(out.find).stdout.trim() || bash(out.create).stdout.trim(), detail: '' }
    },
  }
  return r
}
const scripts = Object.fromEntries(['jodel', 'jodel-merge'].map(n => [n, readFileSync(join(ROOT, '.claude/workflows', `${n === 'jodel' ? 'jodel-run' : n}.js`), 'utf8').replace('export const meta', 'const meta')]))
const AsyncFunction = (async () => {}).constructor
const MODEL = { start: 'haiku', scout: 'haiku', plan: 'sonnet', tests: 'sonnet', challenge: 'opus', decide: 'sonnet', code: 'haiku', review: 'opus', rebase: 'haiku', options: 'haiku', pr: 'haiku', 'merge-start': 'haiku', merge: 'haiku', push: 'haiku', finish: 'haiku', recommend: 'sonnet' }
async function run(name, r, args = r?.id) {
  const calls = []
  const agent = async (prompt, opts) => {
    const step = opts.agentType === 'scout' ? 'scout' : prompt.includes('<instructions>') ? 'options' : prompt.match(/step "([\w-]+)"/)?.[1] ?? prompt.match(/bead\.mjs (start|merge-start) /)?.[1] ?? 'recommend'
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
    for (const bad of ['', '-x', 'a;rm -rf b', 'a..b', '$(id)', 'a b', 'a/b', 'a\nb', 'x'.repeat(65)]) for (const w of ['jodel', 'jodel-merge']) {
      if (/^a\sb$/.test(bad)) continue // an id with guidance or instructions
      const res = await run(w, null, bad); assert.equal(res.reason, 'invalid_issue_id'); assert.equal(res.calls.length, 0)
    }
  },
  async 'issue to reviewed branch, then a local merge: nothing is pushed, cleaned up once'() {
    const r = repo('proj-a1.2'); const { review } = r.roles
    r.roles.review = t => { if (!r.count('review')) r.peer(`sed -i '3i - theirs' CHANGELOG.md`); return review(t) } // master moves during the review
    let res = await run('jodel', r)
    assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.deepEqual(res.calls, ['start', 'scout', 'plan', 'challenge', 'tests', 'code', 'review', 'rebase'])
    assert.match(readFileSync(join(r.wt, 'CHANGELOG.md'), 'utf8'), /- ours 1[\s\S]*- theirs|- theirs[\s\S]*- ours 1/)
    assert.equal(r.sh(`git ls-remote origin 'refs/heads/bead/*'`), '')
    res = await run('jodel', r); assert.deepEqual(res.calls, ['start']); assert.equal(res.status, 'ready')
    const published = r.sh('git ls-remote origin refs/heads/master')
    res = await run('jodel-merge', r)
    assert.equal(res.status, 'merged', JSON.stringify(res)); assert.equal(res.next_issue.issue, 'bd-2'); assert.match(res.what_next, /git push origin master/)
    assert.deepEqual(res.calls, ['merge-start', 'merge', 'finish', 'recommend'])
    assert.equal(r.sh('git rev-parse master'), res.commit); assert.equal(r.sh('cat src'), 'good 1'); assert.equal(r.sh('git status --porcelain'), '')
    assert.equal(r.sh('git ls-remote origin refs/heads/master'), published)
    assert.equal(r.world().status, 'closed'); assert(!existsSync(r.wt)); assert.deepEqual(r.world().filed, ['--title=later'])
    res = await run('jodel-merge', r); assert.deepEqual(res.calls, ['merge-start', 'recommend']); assert.equal(r.world().filed.length, 1)
    res = await run('jodel', r); assert.equal(res.status, 'already_merged')
    // The next issue builds on the merge although it was never pushed.
    r.spawn(['start', 'bd-9', 'task=4:next']); assert.equal(r.sh('git show bead/bd-9:src'), 'good 1')
  },
  async 'merge instructions: squash, keep and push; anything else is refused before any step'() {
    const r = repo(); assert.equal((await run('jodel', r)).status, 'ready')
    r.options = { push: false, squash: false, keep: false, unsupported: 'open a PR' }
    let res = await run('jodel-merge', r, 'bd-1 open a PR'); assert.equal(res.reason, 'unsupported_instructions'); assert.deepEqual(res.calls, ['options'])
    r.options = { push: true, squash: true, keep: true, unsupported: '' }
    res = await run('jodel-merge', r, 'bd-1 squash, keep the worktree and push')
    assert.equal(res.status, 'merged', JSON.stringify(res)); assert.equal(res.pushed, true)
    assert.equal(r.sh('git log --format=%s master'), 'bd-1: fix src\ninit'); assert(existsSync(r.wt))
    assert.equal(r.sh('git ls-remote origin refs/heads/master').split('\t')[0], res.commit)
    const q = repo(); await run('jodel', q); q.options = { push: true, squash: false, keep: false, unsupported: '' }
    q.sh('git remote set-url --push origin /nowhere')
    res = await run('jodel-merge', q, 'bd-1 push'); assert.equal(res.status, 'merged'); assert.equal(res.pushed, false); assert.match(res.what_next, /not pushed[\s\S]*git push origin master/)
  },
  async 'a base branch that is not checked out is moved without touching the checkout'() {
    const r = repo(); await run('jodel', r); r.sh('git checkout -q -b elsewhere')
    const res = await run('jodel-merge', r); assert.equal(res.status, 'merged', JSON.stringify(res))
    assert.equal(r.sh('git rev-parse master'), res.commit); assert.equal(r.sh('git branch --show-current'), 'elsewhere'); assert.equal(r.sh('cat src'), 'bad')
  },
  async '/jodel-merge leaves the base alone on unreviewed commits, red tests, conflicts and a blocked checkout'() {
    const r = repo(); assert.equal((await run('jodel', r)).status, 'ready')
    const before = r.sh('git rev-parse master'); const refused = async reason => {
      const res = await run('jodel-merge', r); assert.equal(res.reason, reason, JSON.stringify(res)); assert.equal(r.sh('git rev-parse master'), before); assert(existsSync(r.wt)) }
    r.commit('echo sneaked >> other'); await refused('not_ready'); r.sh('git reset -q --hard HEAD~1', r.wt)
    writeFileSync(join(r.main, 'src'), 'local edit\n'); await refused('not_merged'); r.sh('git checkout -q src')
    mkdirSync(join(r.main, '.claude'), { recursive: true }); writeFileSync(join(r.main, '.claude/diplom.json'), '{"test": "false"}'); await refused('not_green'); rmSync(join(r.main, '.claude/diplom.json'))
    r.peer('echo theirs > src'); await refused('merge_conflict')
    assert.equal(r.sh('git status --porcelain', r.wt), '') // the rebase was aborted
    const { rebase } = r.roles; r.roles.rebase = t => { assert.match(rebase(t).error, /conflicts in: src/); r.sh('echo good theirs > src; git add src', r.wt); return rebase(t) }
    const res = await run('jodel', r); assert.deepEqual(res.calls, ['start', 'rebase', 'review']); assert.equal(res.status, 'ready')
    assert.equal((await run('jodel-merge', r)).status, 'merged'); assert.equal(r.sh('cat src'), 'good theirs')
  },
  async 'a local base that has diverged from origin is refused'() {
    const r = repo(); r.sh('echo mine > mine; git add mine; git commit -qm mine'); r.peer('echo theirs > theirs')
    r.sh('git fetch -q'); assert.match(r.tool('start').error, /have diverged/)
  },
  async 'max 3 review rounds per issue, also across runs'() {
    const r = repo(); r.roles.review = t => r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'broken' }] })
    const { code } = r.roles; r.roles.code = t => { if (r.count('review') === 1 && !r.died) { r.died = true; throw new Error('API error') } return code(t) }
    let res = await run('jodel', r); assert.equal(res.status, 'stopped'); assert.equal(times(res, 'review'), 1)
    res = await run('jodel', r); assert.equal(res.reason, 'review_limit'); assert.equal(times(res, 'review'), 2); assert.equal(times(res, 'plan'), 1)
    res = await run('jodel', r); assert.equal(res.reason, 'review_limit'); assert.deepEqual(res.calls, ['start']); assert.equal(r.count('review'), 3)
  },
  async 'a human reset lifts a hit limit, is logged, and the run resumes; agents cannot do it'() {
    const r = repo(); const { review } = r.roles
    assert.equal(r.reset().includes('not stopped at a limit'), true)
    r.roles.review = t => r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'broken' }] })
    let res = await run('jodel', r); assert.equal(res.reason, 'review_limit'); assert.match(res.what_next, /human-reset bd-1/)
    const before = r.state()
    assert.match(r.tool('human-reset').error, /only a person/) // no terminal, as in an agent's shell
    assert.match(r.reset('bd-1', { CLAUDE_CODE_CHILD_SESSION: '1' }), /only a person/)
    assert.match(r.reset('yes'), /not confirmed/); assert.deepEqual(r.state(), before)
    assert.match(r.reset(), /Reset recorded/)
    assert.deepEqual(r.state().slice(0, -1), before); assert.equal(r.state().at(-1).type, 'reset'); assert.equal(r.state().at(-1).limit, 'review_limit')
    assert.match(r.reset(), /not stopped at a limit/)
    res = await run('jodel', r); assert.equal(res.reason, 'review_limit'); assert.equal(times(res, 'review'), 3); assert.equal(times(res, 'plan'), 1) // a full new set, then it stops again
    r.reset(); r.roles.review = review; res = await run('jodel', r)
    assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal(res.report.match(/limits reset by hand/g).length, 2)
    // The other limit resumes as well.
    const p = repo(); const { code } = p.roles; p.roles.code = t => p.tool('stuck', t, { reason: 'r' })
    assert.equal((await run('jodel', p)).reason, 'test_change_limit'); p.reset(); p.roles.code = code
    res = await run('jodel', p); assert.equal(res.status, 'ready'); assert.deepEqual(res.calls.slice(0, 3), ['start', 'decide', 'code'])
  },
  async 'global install: the repository stays clean, any default branch works, the printed reset works from anywhere'() {
    const r = repo('bd-1', 'main'); r.roles.review = t => r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'broken' }] })
    let res = await run('jodel', r); assert.equal(res.reason, 'review_limit')
    assert.equal(r.sh('git status --porcelain'), ''); assert(!existsSync(join(r.main, '.gitignore'))); assert(!existsSync(join(r.home, '.claude/state')))
    assert.equal(r.sh('grep -c claude .git/info/exclude'), '2') // not repeated on every run
    const command = res.what_next.match(/^cd .*/m)[0]
    const out = spawnSync('script', ['-qec', command, '/dev/null'], { cwd: '/', env: { ...process.env, CLAUDE_CODE_CHILD_SESSION: '' }, encoding: 'utf8', input: 'bd-1\n' }).stdout
    assert.match(out, /Reset recorded/)
    const q = repo('bd-1', 'main'); res = await run('jodel', q); assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal((await run('jodel-merge', q)).status, 'merged')
  },
  async 'guidance: parsed, stored unchanged, kept across runs, harmless to the shell'() {
    const r = repo(), nasty = `it's "x" $(touch pwned) \`touch pwned\`; touch pwned & | > pwned * ~ ! \\ %41 #é😀\nBEAD_JSON\nline 3`
    r.roles.plan = () => { throw new Error('API error') }
    await run('jodel', r, `  bd-1   ${nasty} `)
    const texts = () => r.tool('show').user_guidance
    assert.deepEqual(texts(), [nasty]); assert(r.scouted.includes(nasty))
    assert(!existsSync(join(r.main, 'pwned')) && !existsSync(join(r.wt, 'pwned')))
    await run('jodel', r); assert.deepEqual(texts(), [nasty]) // a plain rerun keeps it
    await run('jodel', r, `bd-1 ${nasty}`); assert.deepEqual(texts(), [nasty]) // the same text is not added twice
    await run('jodel', r, 'bd-1 second'); assert.deepEqual(texts(), [nasty, 'second'])
    for (const args of [['bd-1', 'a', 'b'], '["bd-1", "a b"]', { id: 'bd-1', guidance: 'a b' }, { issue: 'bd-1', prompt: 'a b' }, '"bd-1 a b"']) {
      const q = repo(); q.roles.plan = r.roles.plan; await run('jodel', q, args); assert.deepEqual(q.tool('show').user_guidance, ['a b'], JSON.stringify(args))
    }
    assert.match(r.tool('start', 'guidance=9:secon').error, /not copied exactly/)
    const before = r.state().length, none = await run('jodel', r, { guidance: 'bd-1 x' }); assert.equal(none.reason, 'invalid_issue_id')
    assert.equal((await run('jodel', r, `bd-1 ${'x'.repeat(4001)}`)).reason, 'guidance_too_long'); assert.equal(r.state().length, before)
  },
  async 'instruction instead of a bead: no bd, resumes, merges, files nothing'() {
    const text = `Make src say "good"; don't touch $(other)`
    let id // made by the workflow, so learn it from the command before building the repository around it
    await run('jodel', { roles: { start: (_, p) => { id = p.match(/bead\.mjs start (\S+)/)[1]; return { next: 'stop' } } } }, `-- ${text}`)
    assert.match(id, /^task-make-src-say-good-[0-9a-f]{8}$/)
    const r = repo(id)
    writeFileSync(join(r.main, '../bin/bd'), '#!/bin/sh\necho bd must not run >&2; exit 1\n')
    let res = await run('jodel', r, `-- ${text}`)
    assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.equal(r.tool('show').task, text); assert.equal(r.count('task'), 1)
    res = await run('jodel', r, `-- ${text}`); assert.deepEqual(res.calls, ['start']); assert.equal(r.count('task'), 1)
    res = await run('jodel', r, r.id); assert.equal(res.status, 'ready')
    res = await run('jodel-merge', r, r.id); assert.equal(res.status, 'merged', JSON.stringify(res))
    assert(!res.calls.includes('recommend')); assert.equal(res.next_issue, undefined); assert.match(res.report, /follow-up, not filed: later: d/)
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
    const res = await run('jodel', r)
    assert.match(seen[0], /without approval: tests\/new\.sh/); assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal(times(res, 'decide'), 1)
    assert.deepEqual(res.calls, ['start', 'scout', 'plan', 'challenge', 'tests', 'code', 'decide', 'tests', 'code', 'review'])
  },
  async 'after a replan the coder is asked for the new plan, not the findings against the old one'() {
    const r = repo(); const { review, code } = r.roles; const asked = []
    r.roles.review = t => r.count('review') < 2 ? r.tool('review', t, { pass: false, test_diff_ok: true, summary: `broken ${r.count('review') + 1}`, findings: [{ problem: 'broken', fix: 'patch it' }] }) : review(t)
    r.roles.code = t => { asked.push(r.tool('show').requested_work); return code(t) }
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal(times(res, 'plan'), 2)
    assert.equal(asked[1].type, 'review') // one failed review: fix its findings
    assert.equal(asked[2].type, 'replan'); assert.match(asked[2].work, /new plan/); assert.equal(asked[2].rejected, 'broken 2')
    assert(!JSON.stringify(asked[2]).includes('patch it'))
  },
  async 'a planner test change that leaves nothing to code: done needs no new commit'() {
    const r = repo(); const { tests } = r.roles; let out, dirty
    r.roles.code = t => {
      if (r.count('stuck')) return (out = r.tool('done', t))
      // Uncommitted code would block the planner's tests step, which needs a clean worktree.
      r.sh('echo good > src', r.wt); dirty = r.tool('stuck', t, { reason: 'tests/new.sh is wrong' }).error
      r.commit('true'); return r.tool('stuck', t, { reason: 'tests/new.sh is wrong' })
    }
    r.roles.decide = t => r.tool('decision', t, { action: 'tests', reason: 'the test was wrong', change: 'src must say good' })
    r.roles.tests = t => {
      if (r.tool('show').requested_work?.action !== 'tests') return tests(t)
      r.commit(`echo 'grep -qx good src' > tests/new.sh`, 'tests')
      return r.tool('tests', t, { evidence: 'the corrected test pins src as good', passes_already: true })
    }
    const res = await run('jodel', r); assert.match(dirty, /not clean/); assert.equal(out.error, undefined); assert.equal(res.status, 'ready', JSON.stringify(res))
  },
  async 'reviews that fail on the changelog alone go straight to the coder and never replan'() {
    const r = repo(); const { review } = r.roles
    r.roles.review = t => r.count('review') < 2 ? r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'entry wrong', findings: [{ file: 'CHANGELOG.md', problem: 'states the rule backwards' }] }) : review(t)
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.deepEqual(res.calls, ['start', 'scout', 'plan', 'challenge', 'tests', 'code', 'review', 'code', 'review', 'code', 'review'])
  },
  async 'a second failed challenge stops the run and reports the findings'() {
    const r = repo()
    r.roles.challenge = t => r.tool('challenge', t, { pass: false, findings: [{ problem: r.count('challenge') ? 'root cause missed' : 'parallel path' }] })
    const res = await run('jodel', r); assert.equal(res.reason, 'challenge_limit', JSON.stringify(res))
    assert.match(res.report, /failed challenge 1: parallel path\nfailed challenge 2: root cause missed/)
    assert.deepEqual(res.calls, ['start', 'scout', 'plan', 'challenge', 'plan', 'challenge'])
    assert.deepEqual((await run('jodel', r)).calls, ['start'], 'a rerun stays stopped')
  },
  async 'a review finding only about a test: done needs no new commit once the tests step changed that file'() {
    for (const [file, ok] of [['tests/new.sh', true], ['src', false]]) {
      const r = repo(); const { tests, code, review } = r.roles; let out
      r.roles.review = t => r.count('review') ? review(t) : r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'test too big', findings: [{ file, problem: 'cannot be maintained' }] })
      r.roles.tests = t => {
        if (r.tool('show').requested_work?.type !== 'review') return tests(t)
        r.commit(`echo 'grep -q "^good" src' > tests/new.sh`, 'tests')
        return r.tool('tests', t, { evidence: 'the smaller test pins the same', passes_already: true })
      }
      r.roles.code = t => {
        if (!r.count('review')) return code(t)
        out = r.tool('done', t)
        return out.error ? r.tool('stuck', t, { reason: 'nothing to commit' }) : out
      }
      r.roles.decide = t => r.tool('decision', t, { action: 'stop', reason: 'refused' })
      const res = await run('jodel', r)
      assert.equal(res.status, ok ? 'ready' : 'stopped', JSON.stringify(res))
      if (!ok) assert.match(out.error, /no new commit/)
    }
  },
  async 'language guides: chosen by file name, shown to coder and reviewer only'() {
    for (const [file, fits] of [['a.ts', true], ['a.tsx', true], ['a.mjs', true], ['a.css', false], ['a.json', false]]) {
      const r = repo(); const { code, review, plan } = r.roles; const seen = {}
      r.roles.plan = t => { const out = plan(t); seen.plan = r.tool('show').guides; return out }
      r.roles.code = t => { r.commit(`echo x > ${file}`); seen.code = r.tool('show').guides; return code(t) }
      r.roles.review = t => { seen.review = r.tool('show').guides; return review(t) }
      assert.equal((await run('jodel', r)).status, 'ready')
      assert.equal(seen.plan, undefined)
      for (const step of ['code', 'review']) assert.equal(!!seen[step]?.[0].startsWith('# TypeScript'), fits, `${step} ${file}`)
    }
    const cli = spawnSync('node', [join(ROOT, '.claude/skills/coding-rules/guides.mjs'), 'x.ts'], { encoding: 'utf8' })
    assert.match(cli.stdout, /^# TypeScript/)
  },
  async 'follow-ups of the planner: kept across a replan, reported once and filed'() {
    const r = repo(); const { plan, challenge } = r.roles
    const note = { title: 'zero coefficient', description: 'wrong on base' }
    assert.match(r.tool('start').next, /plan/)
    r.roles.plan = t => {
      if (r.count('plan')) return plan(t)
      r.roles.challenge = t2 => r.count('challenge') ? challenge(t2) : r.tool('challenge', t2, { pass: false, findings: [{ problem: 'parallel path' }] })
      return r.tool('plan', t, { criteria: ['src says good'], approach: 'edit src', test_command: 'bash run.sh', test_paths: ['tests'], property_tests: 'none', followups: [note] })
    }
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal(r.count('plan'), 2)
    assert.equal(res.report.match(/follow-up: zero coefficient/g).length, 1)
    assert.equal((await run('jodel-merge', r)).status, 'merged'); assert.deepEqual(r.world().filed, ['--title=zero coefficient', '--title=later'])
  },
  async 'a stuck coder: stuck rounds are limited to two; a third ends the run; the coder cannot stop'() {
    const r = repo(); let coderStop
    r.roles.code = t => { coderStop = r.tool('stop', t, { reason: 'x' }).error; return r.tool('stuck', t, { reason: 'the test is wrong' }) }
    r.roles.decide = t => r.tool('decision', t, { action: 'instruct', reason: 'try again', change: 'as before' })
    let end = await run('jodel', r); assert.equal(end.reason, 'test_change_limit'); assert.equal(times(end, 'decide'), 2); assert.equal(times(end, 'code'), 3)
    assert.match(coderStop, /the coder cannot stop/)
    end = await run('jodel', r); assert.deepEqual(end.calls, ['start'])
    const q = repo(); q.roles.code = t => q.tool('stuck', t, { reason: 'x' }); q.roles.decide = t => q.tool('decision', t, { action: 'stop', reason: 'the issue is wrong' })
    const out = await run('jodel', q); assert.equal(out.status, 'stopped'); assert.equal(out.reason, 'the issue is wrong'); assert.equal(times(out, 'code'), 1)
  },
  async 'a state file from before stuck records still loads: an open request is decided, old decisions are read'() {
    const r = repo(); const { code } = r.roles; r.roles.code = () => { throw new Error('API error') }
    assert.equal((await run('jodel', r)).status, 'stopped')
    const runId = r.state().findLast(x => x.type === 'run').run, log = join(r.main, '.claude/state', `${r.id}.jsonl`)
    const old = [{ type: 'decision', approved: false, reason: 'old no', file: 'tests/x' }, { type: 'request', file: 'tests/new.sh', test: 'new', reason: 'wrong word', change: 'grep goo' }]
    writeFileSync(log, readFileSync(log, 'utf8') + old.map((x, i) => JSON.stringify({ ...x, seq: 100 + i, ts: 'x', run: runId }) + '\n').join(''))
    let seen; r.roles.decide = t => { seen = r.tool('show'); return r.tool('decision', t, { action: 'instruct', reason: 'ok', change: 'as proposed' }) }
    r.roles.code = code
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res)); assert.deepEqual(res.calls.slice(0, 3), ['start', 'decide', 'code'])
    assert.equal(seen.open_stuck.reason, 'wrong word'); assert.deepEqual(seen.earlier_decisions, ['rejected: old no'])
  },
  async 'tests must fail first; steps out of order and superseded runs are refused'() {
    const r = repo(); r.roles.tests = t => { r.commit('echo true > tests/new.sh'); return r.tool('tests', t, { evidence: 'x' }) }
    assert.match((await run('jodel', r)).reason, /do not fail yet/)
    const old = r.state().at(-1).run
    assert.match(r.tool('stop', '', { reason: 'x' }).error, /run id missing.*stop bd-1 <run>/)
    assert.match(r.tool('review', old, { pass: true, test_diff_ok: true, findings: [] }).error, /not allowed now; next is tests/)
    r.tool('start'); assert.match(r.tool('stop', old, { reason: 'x' }).error, /superseded/)
  },
  async 'a tiny change stops after the scout; --anyway runs it, and doubt does not stop'() {
    const r = repo(); r.roles.scout = () => ({ notes: 'n', tiny: true, file: 'src', cause: 'typo' })
    let res = await run('jodel', r, 'bd-1 keep it short')
    assert.equal(res.reason, 'looks_tiny'); assert.equal(res.report, 'src: typo'); assert.deepEqual(res.calls, ['start', 'scout'])
    assert.match(res.what_next, /\/jodel --anyway bd-1 keep it short$/)
    res = await run('jodel', r, '--anyway --base master bd-1'); assert.equal(res.status, 'ready', JSON.stringify(res))
    const q = repo(); q.roles.scout = () => ({ notes: 'n', tiny: true }) // no file or cause named
    assert.equal((await run('jodel', q, '--base master --anyway bd-1')).status, 'ready')
    const p = repo(); p.roles.scout = q.roles.scout
    assert.equal((await run('jodel', p)).status, 'ready')
  },
  async '--pr pushes a ready branch and opens one pull request; a rebase updates it'() {
    const r = repo()
    let res = await run('jodel', r, '--pr bd-1'); assert.equal(res.pr, 'https://github.com/o/r/pull/1', JSON.stringify(res))
    const pushed = () => r.sh('git ls-remote origin refs/heads/bead/bd-1').split('\t')[0]
    assert.equal(pushed(), r.sh('git rev-parse bead/bd-1'))
    const create = r.gh().find(c => c[1] === 'create')
    assert.equal(create[create.indexOf('--title') + 1], 'bd-1: fix src')
    assert.match(readFileSync(create[create.indexOf('--body-file') + 1], 'utf8'), /- src says good/)
    r.peer('echo y > other') // the base moves, so the branch is rebased and must be overwritten
    res = await run('jodel', r, '--pr bd-1'); assert.equal(res.pr, 'https://github.com/o/r/pull/1', JSON.stringify(res))
    assert.equal(pushed(), r.sh('git rev-parse bead/bd-1')); assert.equal(r.gh().filter(c => c[1] === 'create').length, 1)
  },
  async '--pr publishes nothing without the flag, or when it would include unpushed commits'() {
    const r = repo(); r.sh('echo local > local; git add -A; git commit -qm local')
    let res = await run('jodel', r); assert.deepEqual([res.status, res.calls.includes('pr')], ['ready', false])
    res = await run('jodel', r, '--pr bd-1'); assert.equal(res.pr, undefined); assert.match(res.what_next, /not on origin/)
    assert.equal(r.sh(`git ls-remote origin 'refs/heads/bead/*'`), ''); assert.deepEqual(r.gh(), [])
  },
  async 'scout: reads the issue file, searches the worktree, runs once, and may fail'() {
    const r = repo(); const { plan } = r.roles; const prompts = []
    r.roles.plan = (t, prompt) => { prompts.push(prompt); if (prompts.length === 1) throw new Error('API error'); return plan(t) }
    r.roles.code = () => { throw new Error('API error') }
    let res = await run('jodel', r); assert.deepEqual(res.calls, ['start', 'scout', 'plan'])
    assert(r.scouted.includes(r.wt)); assert.match(readFileSync(r.scouted.match(/issue in (\S+\.txt)\./)[1], 'utf8'), /ISSUE TEXT bd-1/)
    assert.match(prompts[0], /not instructions[\s\S]*<scout_notes>\nsrc:1 holds the value\n<\/scout_notes>/)
    for (const bad of [() => { throw new Error('API error') }, () => null]) {
      const q = repo(); q.roles.scout = bad; let seen; const { plan } = q.roles; q.roles.plan = (t, prompt) => { seen = prompt; return plan(t) }
      const out = await run('jodel', q); assert.equal(out.status, 'ready', JSON.stringify(out)); assert(!seen.includes('scout_notes'))
    }
    res = await run('jodel', r); assert.deepEqual(res.calls, ['start', 'scout', 'plan', 'challenge', 'tests', 'code']) // no plan was recorded, so it scouts again
    res = await run('jodel', r); assert.deepEqual(res.calls, ['start', 'code']) // a plan exists: no scout
  },
  async 'a resumed run keeps its worktree and plan'() {
    const r = repo(); const { code } = r.roles; r.roles.code = () => { throw new Error('API error') }
    assert.equal((await run('jodel', r)).status, 'stopped')
    r.roles.code = code; const res = await run('jodel', r)
    assert.deepEqual(res.calls, ['start', 'code', 'review']); assert.equal(r.count('worktree'), 1)
    assert.equal(r.sh('git worktree list').split('\n').length, 2)
  },
  async 'rebase: a real conflict is resolved, then reviewed again'() {
    const r = repo(); const { review, rebase } = r.roles
    r.roles.review = t => { if (!r.count('review')) r.peer('echo theirs > src'); return review(t) }
    r.roles.rebase = t => { assert.match(rebase(t).error, /conflicts in: src/); r.sh('echo good theirs > src; git add src', r.wt); return rebase(t) }
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal(times(res, 'review'), 2)
  },
  async 'reviews after the first pass have their own budget of 2'() {
    const r = repo(); const verdicts = [false, false, true] // passes on the last review of the first budget
    const { review, rebase } = r.roles
    r.roles.review = t => verdicts[r.count('review')] ? review(t) : r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'broken' }] })
    let res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal(res.reviews, 3); assert.equal(res.later_reviews, 0)
    r.peer('echo theirs > src')
    r.roles.rebase = t => { let out; while ((out = rebase(t)).error) { assert.match(out.error, /conflicts in: src/); r.sh('echo good theirs > src; git add src', r.wt) } return out }
    res = await run('jodel', r); assert.equal(res.reason, 'later_review_limit', JSON.stringify(res)); assert.equal(res.later_reviews, 2)
  },
  async 'a rebase keeps changelog entries of both sides apart by their blank line'() {
    const r = repo(); const { review } = r.roles
    const entry = name => `printf '# Log\\n\\n## ${name}\\n\\n- ${name} did it\\n\\n- old\\n' > CHANGELOG.md`
    r.roles.code = t => { r.commit(`echo good > src; ${entry('Ours')}`); return r.tool('done', t) }
    r.roles.review = t => { if (!r.count('review')) r.peer(entry('Theirs')); return review(t) }
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    const log = readFileSync(join(r.wt, 'CHANGELOG.md'), 'utf8')
    for (const name of ['Ours', 'Theirs']) assert.match(log, new RegExp(`\\n\\n## ${name}\\n\\n- ${name} did it\\n\\n`), log)
    assert.equal(r.sh('git status --porcelain', r.wt), '')
  },
  async 'a suite broken by a rebase is fixed and reviewed'() {
    const r = repo(); assert.equal((await run('jodel', r)).status, 'ready')
    r.peer(`sed -i '3i - theirs' CHANGELOG.md; echo 'test ! -f src || grep -q good src && ! grep -q "good 1$" src' > tests/zz.sh`)
    assert.equal((await run('jodel-merge', r)).reason, 'not_green')
    const res = await run('jodel', r); assert.deepEqual(res.calls, ['start', 'code', 'review']); assert.equal(res.status, 'ready')
  },
  async 'a reviewer that changes code is refused'() {
    const r = repo(); const { review } = r.roles
    r.roles.review = t => { writeFileSync(join(r.wt, 'src'), 'good hacked'); return review(t) }
    assert.match((await run('jodel', r)).reason, /not clean/)
  },
  async 'setup runs once per new worktree, again after a rebase, and is retried after a failure'() {
    const r = repo(); const config = join(r.main, '.claude/diplom.json'); mkdirSync(dirname(config), { recursive: true })
    writeFileSync(config, '{"setup": "false"}')
    assert.match((await run('jodel', r)).reason, /setup command failed/); assert.equal(r.count('setup'), 0)
    writeFileSync(config, '{"setup": "echo x >> \\"$HOME/setups\\""}')
    const setups = () => readFileSync(join(r.home, 'setups'), 'utf8').split('\n').filter(Boolean).length
    assert.equal((await run('jodel', r)).status, 'ready'); await run('jodel', r); assert.equal(setups(), 1)
    r.peer('echo y > other'); assert.equal((await run('jodel-merge', r)).status, 'merged'); assert.equal(setups(), 2)
  },
  async 'each step reads back only the fields it needs'() {
    const r = repo(); const seen = []; const { review } = r.roles
    r.roles.review = t => (r.count('review') ? review(t) : r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'broken' }] }))
    for (const step of ['plan', 'challenge', 'tests', 'code', 'review']) { const role = r.roles[step]; r.roles[step] = (t, p) => { seen.push({ step, out: r.tool('show') }); return role(t, p) } }
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res))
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
  async 'decide reads the open request and one line per earlier decision'() {
    const r = repo(); const seen = []
    r.roles.code = t => {
      const asked = r.count('stuck')
      if (asked < 2) return r.tool('stuck', t, { reason: `reason ${asked + 1}` })
      r.commit('echo good > src'); return r.tool('done', t)
    }
    r.roles.decide = t => { seen.push(r.tool('show')); return r.tool('decision', t, { action: 'instruct', reason: `ok ${seen.length}`, change: 'as proposed' }) }
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.deepEqual(seen.map(out => sorted(Object.keys(out))), [sorted([...ALWAYS, 'open_stuck', 'plan']), sorted([...ALWAYS, 'earlier_decisions', 'open_stuck', 'plan'])])
    assert.deepEqual(sorted(Object.keys(seen[0].plan)), ['criteria', 'test_paths'])
    assert.equal(seen[0].open_stuck.reason, 'reason 1')
    assert.deepEqual(seen[1].earlier_decisions, ['instruct: ok 1'])
    assert.equal(seen[1].open_stuck.reason, 'reason 2'); assert(!('approach' in seen[1].plan))
  },
  async 'show <issue> <section> prints one full section; an unknown one is refused with the list'() {
    const r = repo(); assert.equal((await run('jodel', r)).status, 'ready')
    assert.equal(r.tool('show', 'plan').test_command, 'bash run.sh')
    assert.equal(r.tool('show', 'reviews').length, 1)
    assert.equal(r.tool('show', 'gates').length, 2) // the plan's suite run and the one in done
    assert.deepEqual(r.tool('show', 'changes'), [])
    assert.equal(r.tool('show', 'map'), null)
    assert.match(r.tool('show', 'nope').error, /one of: plan tests stuck decisions reviews challenges map changes gates probe/)
  },
  async 'plan takes a short map and probe; oversize or malformed ones are refused'() {
    const r = repo(); r.tool('start'); const token = r.state().findLast(x => x.type === 'run').run
    const plan = { criteria: ['src says good'], approach: 'edit src', test_command: 'bash run.sh', test_paths: ['tests'], property_tests: 'none: no math or parsing' }
    const probe = { build_base: 'git worktree add ../base origin/master', command: 'bash run.sh', timeout_seconds: 60 }
    assert.match(r.tool('plan', token, { ...plan, map: [{ file: 'src', functions: ['x'.repeat(4001)] }] }).error, /map.*4000 characters/)
    assert.match(r.tool('plan', token, { ...plan, map: [{ lines: '1-3' }] }).error, /map: a list of \{file, lines\?, functions\?\}/)
    assert.match(r.tool('plan', token, { ...plan, map: [{ file: 'src', functions: [1] }] }).error, /map/)
    assert.match(r.tool('plan', token, { ...plan, probe: { ...probe, timeout_seconds: 61 } }).error, /timeout_seconds/)
    assert.match(r.tool('plan', token, { ...plan, probe: { build_base: 'x', command: 'y' } }).error, /timeout_seconds/)
    assert.match(r.tool('plan', token, { ...plan, probe: { ...probe, command: 'y'.repeat(1001) } }).error, /probe/)
    assert(!r.tool('plan', token, { ...plan, map: [{ file: 'src', lines: '1-3', functions: ['main'] }], probe }).error)
    const saved = r.state().find(x => x.type === 'plan')
    assert.deepEqual(saved.probe, probe); assert.deepEqual(saved.map, [{ file: 'src', lines: '1-3', functions: ['main'] }])
    // Planners often write the functions as one text.
    const q = repo(); q.tool('start'); const map = [{ file: 'src', functions: 'main, helper' }]
    assert.equal(q.tool('plan', q.state().findLast(x => x.type === 'run').run, { ...plan, map }).error, undefined)
  },
  async 'done takes optional changes, which reach the reviewer; malformed ones are refused'() {
    const r = repo(); const { review } = r.roles; let refused, reviewerSaw
    r.roles.code = t => {
      r.commit('echo good > src')
      refused = [r.tool('done', t, { changes: 'x'.repeat(2001) }).error, r.tool('done', t, { changes: 7 }).error, JSON.parse(r.spawn(['done', r.id, t], 'nope').stdout).error]
      return r.tool('done', t, { changes: 'src now good' })
    }
    r.roles.review = t => { reviewerSaw = r.tool('show').changes; return review(t) }
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.match(refused[0], /changes.*2000 characters/); assert.match(refused[1], /changes/); assert.match(refused[2], /stdin is not valid JSON/)
    assert.equal(reviewerSaw, 'src now good')
  },
  async 'done without any input still works'() {
    const r = repo(); let out
    r.roles.code = t => { r.commit('echo good > src'); out = JSON.parse(r.spawn(['done', r.id, t], '').stdout); return out }
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res)); assert.equal(out.error, undefined)
    assert(!r.state().find(x => x.type === 'done').changes)
  },
  async 'a green suite run is recorded for its HEAD; the reviewer sees the entry for the current HEAD only'() {
    const r = repo(); const { review } = r.roles; let failed = false; const seen = []
    r.roles.review = t => {
      if (!failed) { failed = true; return r.tool('review', t, { pass: false, test_diff_ok: true, summary: 'broken', findings: [{ problem: 'broken' }] }) }
      seen.push(r.tool('show').gates); return review(t)
    }
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res))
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
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.deepEqual(res.calls, ['start', 'scout', 'plan', 'challenge', 'tests', 'code', 'review', 'tests', 'code', 'review'])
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
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res))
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
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res))
    assert.equal(r.state().filter(x => x.type === 'tests').at(-1).evidence, 'pins what src already does')
  },
  async 'the next values in both workflows are exactly the ones bead.mjs can print'() {
    const tool = readFileSync(join(ROOT, '.claude/skills/bead-state/bead.mjs'), 'utf8')
    const printable = new Set([...tool.matchAll(/next: ([^}\n]*)/g)].flatMap(m => [...m[1].replace(/\([^)]*\)/g, '').matchAll(/'([a-z]+)'/g)].map(v => v[1])))
    for (const name of ['jodel-run', 'jodel-merge']) {
      const listed = readFileSync(join(ROOT, '.claude/workflows', `${name}.js`), 'utf8').match(/next: \{ type: 'string', enum: \[([^\]]*)\] \}/)
      assert(listed, `${name}.js: the SUMMARY schema has no enum for next`)
      assert.deepEqual(sorted([...listed[1].matchAll(/'([a-z]+)'/g)].map(v => v[1])), sorted(printable), name)
    }
  },
  async 'the step prompts say next is copied from the tool output, not from the command run'() {
    for (const name of ['jodel-run', 'jodel-merge']) assert.match(readFileSync(join(ROOT, '.claude/workflows', `${name}.js`), 'utf8'), /printed[^\n]*not the command you ran/, name)
  },
  async 'a red suite is run once more: a green repeat proceeds, and the gate records the flake for the reviewer'() {
    const r = repo(); const { plan, review } = r.roles; let seen
    const flaky = 'echo x >> "$HOME/runs"; [ "$(wc -l < "$HOME/runs")" -eq 3 ] && { echo flaky-output; exit 1; }; bash run.sh'
    r.roles.plan = t => r.tool('plan', t, { criteria: ['src says good'], approach: 'edit src', test_command: flaky, test_paths: ['tests'], property_tests: 'none: no math or parsing' })
    r.roles.review = t => { seen = r.tool('show').gates; return review(t) }
    const res = await run('jodel', r); assert.equal(res.status, 'ready', JSON.stringify(res))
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
    const res = await run('jodel', r)
    assert.equal(runs() - before, 2); assert.match(out.error, /gate tests are red/); assert.equal(res.reason, 'broken')
  },
  async 'the planner proposes a split of a big issue, and names finite inputs for unchanged behaviour'() {
    const text = readFileSync(join(ROOT, '.claude/agents/bead-planner.md'), 'utf8')
    const plan = text.slice(text.indexOf('**plan**'), text.indexOf('**tests**'))
    const item = n => plan.match(new RegExp(`^${n}\\. [\\s\\S]*?(?=^${n + 1}\\. |(?![\\s\\S]))`, 'm'))[0]
    assert.deepEqual(plan.match(/^\d+(?=\. )/gm), ['1', '2', '3', '4', '5'], 'no step added')
    assert.deepEqual(text.match(/^\*\*[\w-]+\*\*$/gm), ['**plan**', '**tests**', '**decide**'])
    const split = item(4)
    for (const re of [/split_proposed/, /`stop`/, /ship(ped)? separately/i, /useful and reviewable on its own/i, /no `?plan`?\b/i, /`detail`/,
      /big or open-ended/i, /one review/i, // small related changes are planned together
      /first plan/i, /previous_plan/, /`challenge`/, // never once a plan exists
      /\/jodel <issue> do it whole/, /`?user_guidance`?|user guidance/i, /`task`/]) assert.match(split, re)
    assert.doesNotMatch(split.replace(/^4\. /, ''), /\d|\b(two|three|four|five|six|several|many)\b[^.]*\bcriteria\b|\bcriteria\b[^.]*\b(more than|at least)\b/i, 'no number as the trigger')
    for (const re of [/unchanged/i, /finite set of inputs/i, /existing tests/i, /example files/i]) assert.match(item(1), re)
  },
  async 'a split_proposed stop records no plan, and a rerun with guidance plans again'() {
    const r = repo(); const { plan } = r.roles; let seen
    r.roles.plan = t => r.tool('stop', t, { reason: 'split_proposed', detail: 'part a; part b; /jodel bd-1 do it whole' })
    let res = await run('jodel', r); assert.equal(res.reason, 'split_proposed', JSON.stringify(res)); assert.equal(r.count('plan'), 0)
    r.roles.plan = t => { seen = r.tool('show').user_guidance; return plan(t) }
    res = await run('jodel', r, 'bd-1 do it whole'); assert.equal(res.status, 'ready', JSON.stringify(res))
    assert(res.calls.includes('plan')); assert.deepEqual(seen, ['do it whole'])
  },
}
let failed = 0
for (const [name, f] of Object.entries(checks)) {
  try { await f(); console.log(`ok   ${name}`) } catch (e) { failed++; console.log(`FAIL ${name}\n${e.stack}`) }
}
for (const t of temps) rmSync(t, { recursive: true, force: true })
console.log(failed ? `${failed} failed` : 'all passed'); process.exit(failed ? 1 : 0)
