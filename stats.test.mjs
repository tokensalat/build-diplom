// node --test stats.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const tmp = () => mkdtempSync(join(tmpdir(), 'stats-'))
const write = (file, lines) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, lines.map(l => typeof l === 'string' ? l : JSON.stringify(l)).join('\n') + '\n')
}
const rec = (type, extra = {}) => ({ seq: 1, ts: '2026-01-01T00:00:00.000Z', run: 'aaaaaaaa', type, ...extra })
const state = (repo, id, recs) => write(join(repo, '.claude/state', `${id}.jsonl`), recs)
const transcript = (config, session, name, lines, project = '-some-project', wf = 'wf_1') =>
  write(join(config, 'projects', project, session, 'subagents/workflows', wf, `agent-${name}.jsonl`), lines)

const user = content => ({ type: 'user', message: { role: 'user', content } })
const framed = id => user('[Workflow harness — computed task] Not typed by the user. The computed task text follows:\n' +
  `  Issue ${id}, step "plan". Do it.\n  TOOL=x`)
const prompt = id => user(`Issue ${id}, step "code". Do it.\nTOOL=x`)
const usage = (input, create, read, output) =>
  ({ input_tokens: input, cache_creation_input_tokens: create, cache_read_input_tokens: read, output_tokens: output })
const reply = (id, model, u) => ({ type: 'assistant', message: { id, model, role: 'assistant', content: [], usage: u } })

function run(args, config, env = {}) {
  return spawnSync(process.execPath, [join(HERE, 'stats.mjs'), ...args],
    { encoding: 'utf8', timeout: 60000, env: { ...process.env, CLAUDE_CONFIG_DIR: config, ...env } })
}
// { 'repo\tissue': { cells, tokens: ['model input cache_read output'], unknown } }, keys in output order.
function parse(out) {
  const rows = {}
  let row
  for (const line of out.split('\n').filter(Boolean)) {
    if (line.startsWith('repo\tissue')) continue
    if (line.startsWith('\t')) {
      const [, tag, model, ...n] = line.split('\t')
      assert.equal(tag, 'tokens', line)
      assert.ok(row, `token line before any issue row: ${line}`)
      if (model.startsWith('unknown') && !n.length) row.unknown = true
      else row.tokens.push([model, ...n].join(' '))
    } else {
      const cells = line.split('\t')
      const key = `${cells[0]}\t${cells[1]}`
      assert.ok(!rows[key], `two rows for ${key}`)
      row = rows[key] = { cells: cells.slice(2), tokens: [], unknown: false }
    }
  }
  return rows
}
function stats(repos, config, env) {
  const r = run(repos, config, env)
  assert.equal(r.status, 0, r.stderr)
  return parse(r.stdout)
}
const line = (model, input, read, output) => `${model} input=${input} cache_read=${read} output=${output}`

test('no argument prints usage and fails', () => {
  const r = run([], tmp())
  assert.notEqual(r.status, 0)
  assert.match(r.stdout + r.stderr, /usage/i)
  assert.match(r.stdout + r.stderr, /stats\.mjs/)
})

test('one row per state file over all repos, sorted by id; other files ignored', () => {
  const a = tmp(), b = tmp(), none = tmp()
  state(a, 'x-2', [rec('run')])
  state(a, 'x-1', [rec('run')])
  state(b, 'y.3', [rec('run')])
  write(join(a, '.claude/state/log/x-9.jsonl'), [rec('run')])
  write(join(a, '.claude/state/config.json'), [{}])
  const rows = stats([a, none, b], tmp())
  assert.deepEqual(Object.keys(rows), [`${a}\tx-1`, `${a}\tx-2`, `${b}\ty.3`])
})

test('a repo without .claude/state gives no rows', () => {
  assert.deepEqual(stats([tmp(), join(tmp(), 'absent')], tmp()), {})
})

test('outcome comes from the records', () => {
  const repo = tmp()
  const cases = {
    a: [[rec('run'), rec('merged'), rec('stop', { reason: 'late' })], 'merged'],
    b: [[rec('pr'), rec('stop', { reason: 'review_limit' })], 'stopped: review_limit'],
    c: [[rec('pr'), rec('finished')], 'PR'],
    d: [[rec('stop', { reason: 'old' }), rec('run')], 'unfinished'],
    e: [[rec('run'), rec('plan')], 'unfinished'],
    f: [[rec('stop', { reason: 'two\nlines\tand tab' })], 'stopped: two lines and tab'],
  }
  for (const [id, [recs]] of Object.entries(cases)) state(repo, id, recs)
  const rows = stats([repo], tmp())
  for (const [id, [, want]] of Object.entries(cases)) assert.equal(rows[`${repo}\t${id}`].cells[0], want, id)
})

test('counts reviews, failed reviews, stucks and minutes', () => {
  const repo = tmp(), at = ts => ({ ts })
  state(repo, 'a', [
    rec('run', at('2026-01-01T10:05:00.000Z')),
    rec('review', { ...at('2026-01-01T10:00:00.000Z'), pass: false }),
    rec('stuck', at('2026-01-01T10:10:00.000Z')),
    rec('review', { ...at('not a date'), pass: false }),
    rec('stuck', at(undefined)),
    rec('challenge', { ...at('2026-01-01T10:20:00.000Z'), pass: false }),
    rec('review', { ...at('2026-01-01T12:02:40.000Z'), pass: true }),
  ])
  state(repo, 'b', [rec('run', at('nope'))])
  state(repo, 'c', [rec('run')])
  const rows = stats([repo], tmp())
  assert.deepEqual(rows[`${repo}\ta`].cells.slice(1), ['3', '2', '2', '123'])
  assert.deepEqual(rows[`${repo}\tb`].cells.slice(1), ['0', '0', '0', 'unknown'])
  assert.deepEqual(rows[`${repo}\tc`].cells.slice(1), ['0', '0', '0', '0'])
})

test('tokens per model over sessions, projects and workflows; a message id counts once', () => {
  const repo = tmp(), config = tmp()
  state(repo, 'a', [rec('run', { session: 's1' }), rec('run', { session: 's2' }), rec('run', { session: 's1' })])
  transcript(config, 's1', '1', [prompt('a'), reply('m1', 'opus', usage(1, 2, 3, 4)), reply('m1', 'opus', usage(1, 2, 3, 4)),
    reply('m2', 'haiku', { input_tokens: 5, output_tokens: 6 }), reply('m0', '<synthetic>', usage(0, 0, 0, 0))])
  transcript(config, 's1', '2', [prompt('a'), reply('m1', 'opus', usage(1, 2, 3, 4)), reply('m3', 'opus', usage(10, 20, 30, 40))], '-other', 'wf_2')
  transcript(config, 's2', '3', [prompt('a'), reply('m4', undefined, usage(1, 0, 0, 1))])
  // not a workflow agent
  write(join(config, 'projects/-some-project/s1/subagents/agent-x.jsonl'), [prompt('a'), reply('m9', 'opus', usage(999, 0, 0, 999))])
  // a session no run record names
  transcript(config, 's3', '4', [prompt('a'), reply('m8', 'opus', usage(999, 0, 0, 999))])
  const row = stats([repo], config)[`${repo}\ta`]
  assert.deepEqual(row.tokens, [line('haiku', 5, 0, 6), line('opus', 33, 33, 44), line('unknown', 1, 0, 1)])
  assert.equal(row.unknown, false)
})

test('without CLAUDE_CONFIG_DIR the transcripts are under ~/.claude', () => {
  const repo = tmp(), home = tmp()
  state(repo, 'a', [rec('run', { session: 's1' })])
  transcript(join(home, '.claude'), 's1', '1', [prompt('a'), reply('m1', 'opus', usage(1, 0, 0, 2))])
  assert.deepEqual(stats([repo], '', { HOME: home })[`${repo}\ta`].tokens, [line('opus', 1, 0, 2)])
})

test('only agents whose own prompt names the issue count', () => {
  const repo = tmp(), config = tmp()
  state(repo, 'x-1', [rec('run', { session: 's' })])
  state(repo, 'x-12', [rec('run', { session: 's' })])
  const agent = (name, records, n) => transcript(config, 's', name, [...records, reply(`m${name}`, 'opus', usage(n, 0, 0, n))])
  agent('plain', [prompt('x-1')], 1)
  // the relayed user request quotes another issue's step line; the framed, indented task follows
  agent('framed', [user('[Workflow harness — user request] The user said:\nIssue x-12, step "plan". please'), framed('x-1')], 2)
  agent('blocks', [user([{ type: 'text', text: 'Issue x-1, step "review". Look.' }])], 4)
  agent('other', [prompt('x-12')], 8)
  agent('scout', [user('Scout the code for x-1.')], 16)
  agent('result', [user('Scout.'), user([{ type: 'tool_result', content: 'Issue x-1, step "plan".' }])], 32)
  agent('midline', [user('Read the line "Issue x-1, step "plan"" in the log.')], 64)
  const rows = stats([repo], config)
  assert.deepEqual(rows[`${repo}\tx-1`].tokens, [line('opus', 7, 0, 7)])
  assert.deepEqual(rows[`${repo}\tx-12`].tokens, [line('opus', 8, 0, 8)])
})

test('missing data shows as unknown, never zero', () => {
  const repo = tmp(), config = tmp()
  state(repo, 'none', [rec('run', { session: 'gone' })])
  state(repo, 'nosession', [rec('run')])
  state(repo, 'norun', [rec('plan')])
  state(repo, 'format', [rec('run', { session: 'f' })])
  state(repo, 'part1', [rec('run', { session: 'p' }), rec('run')])
  state(repo, 'part2', [rec('run', { session: 'p' }), rec('run', { session: 'gone' })])
  state(repo, 'part3', [rec('run', { session: 'p' }), rec('run', { session: 'f' })])
  transcript(config, 'f', '1', [prompt('format'), reply('m1', 'opus', { prompt_tokens: 3, completion_tokens: 4 })])
  for (const id of ['part1', 'part2', 'part3']) transcript(config, 'p', id, [prompt(id), reply(id, 'opus', usage(1, 0, 0, 1))])
  const rows = stats([repo], config)
  for (const id of ['none', 'nosession', 'norun', 'format']) {
    assert.deepEqual(rows[`${repo}\t${id}`].tokens, [], id)
    assert.equal(rows[`${repo}\t${id}`].unknown, true, id)
  }
  for (const id of ['part1', 'part2', 'part3']) {
    assert.deepEqual(rows[`${repo}\t${id}`].tokens, [line('opus', 1, 0, 1)], id)
    assert.equal(rows[`${repo}\t${id}`].unknown, true, id)
  }
})

const JUNK = ['', '{', 'null', '7', '"x"', '[1]', '{}', '{"type":"assistant"}', '{"type":"user"}', '{"type":"user","message":null}',
  '{"type":"user","message":{"content":[null,7]}}', '{"type":"assistant","message":{"id":"j"}}',
  '{"type":"assistant","message":{"id":"j","usage":null}}', '{"type":"assistant","message":{"id":"j","usage":{"input_tokens":"9","output_tokens":9}}}']

test('malformed lines are skipped; nothing is written; no money', () => {
  const repo = tmp(), config = tmp()
  state(repo, 'a', [...JUNK, rec('run', { session: 's' }), ...JUNK, rec('review', { pass: false })])
  transcript(config, 's', '1', [...JUNK, prompt('a'), ...JUNK, reply('m1', 'opus', usage(1, 1, 1, 1)), '{"type":"assi'])
  const snapshot = dir => readdirSync(dir, { recursive: true }).sort().map(f => {
    const s = statSync(join(dir, f))
    return [f, s.mtimeMs, s.isFile() && readFileSync(join(dir, f), 'utf8')]
  })
  const before = [snapshot(repo), snapshot(config)]
  const r = run([repo], config)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual([snapshot(repo), snapshot(config)], before)
  const row = parse(r.stdout)[`${repo}\ta`]
  assert.deepEqual(row.cells.slice(1, 4), ['1', '1', '0'])
  assert.deepEqual(row.tokens, [line('opus', 2, 1, 1)])
  assert.doesNotMatch(r.stdout.replaceAll(repo, ''), /[$€£]|\b(usd|eur|cost|price)\b/i)
})

test('random transcripts: sums match, each message id once per issue', () => {
  let seed = 7
  const rnd = n => (seed = (seed * 48271) % 2147483647) % n
  for (let round = 0; round < 15; round++) {
    const repo = tmp(), config = tmp(), ids = ['p-1', 'p-2', 'p-3']
    const want = {}
    for (const id of ids) {
      state(repo, id, [rec('run', { session: `s-${id}` }), rec('run', { session: 'shared' })])
      const pool = Array.from({ length: 1 + rnd(8) }, (_, i) => ({ id: `${id}-m${i}`, model: ['opus', 'sonnet', 'haiku'][rnd(3)],
        u: [1 + rnd(1000), rnd(1000), rnd(100000), rnd(1000)] }))
      const seen = new Set()
      for (const session of [`s-${id}`, 'shared']) {
        const lines = [rnd(2) ? prompt(id) : framed(id)]
        for (let i = rnd(12) + 1; i > 0; i--) {
          const m = pool[rnd(pool.length)]
          seen.add(m)
          if (rnd(3) === 0) lines.push(JUNK[rnd(JUNK.length)])
          lines.push(reply(m.id, m.model, usage(...m.u)))
        }
        transcript(config, session, id, lines)
      }
      const sum = {}
      for (const { model, u: [input, create, read, output] } of seen) {
        const s = sum[model] ??= [0, 0, 0]
        s[0] += input + create; s[1] += read; s[2] += output
      }
      want[id] = Object.keys(sum).sort().map(m => line(m, ...sum[m]))
    }
    const rows = stats([repo], config)
    for (const id of ids) assert.deepEqual(rows[`${repo}\t${id}`].tokens, want[id], `round ${round} ${id}`)
  }
})

test('README says how to run stats.mjs and which agents are left out', () => {
  const readme = readFileSync(join(HERE, 'README.md'), 'utf8')
  assert.match(readme, /node \S*stats\.mjs/)
  assert.match(readme, /node --test \S*stats\.test/)
  assert.match(readme, /not counted/i)
})
