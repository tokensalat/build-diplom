// node stats.mjs <repo>... : per issue in each repo's .claude/state, the outcome, review and stuck
// counts, minutes, and tokens per model from the workflow agents' transcripts. Writes nothing.
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
if (!args.length) { console.error('usage: node stats.mjs <repo>...'); process.exit(2) }

const entries = dir => { try { return readdirSync(dir, { withFileTypes: true }) } catch { return [] } }
const read = file => { try { return readFileSync(file, 'utf8') } catch { return '' } }
const num = v => typeof v === 'number' && Number.isFinite(v)
// JSON objects, one per line; anything else is skipped
const objects = text => text.split('\n').flatMap(line => {
  try { const v = JSON.parse(line); return v && typeof v === 'object' && !Array.isArray(v) ? [v] : [] } catch { return [] }
})

const RELAYED = '[Workflow harness — user request]'
// The issue a workflow agent works on: its first prompt line `Issue <id>, step "`. The relayed user request is skipped.
function ownerOf(recs) {
  for (const r of recs) {
    const c = r.type === 'user' && r.message && typeof r.message === 'object' ? r.message.content : undefined
    const text = typeof c === 'string' ? c
      : Array.isArray(c) ? c.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : ''
    if (!text || text.trimStart().startsWith(RELAYED)) continue
    const m = text.match(/^\s*Issue (\S+), step "/m)
    if (m) return m[1]
  }
  return null
}

// [input with cache creation, cache read, output]; null without usage; 'bad' when the usage has another shape
function usageOf(m) {
  const u = m.usage
  if (u === undefined || u === null) return null
  if (typeof u !== 'object') return 'bad'
  const create = u.cache_creation_input_tokens ?? 0, cacheRead = u.cache_read_input_tokens ?? 0
  if (![u.input_tokens, u.output_tokens, create, cacheRead].every(num)) return 'bad'
  return [u.input_tokens + create, cacheRead, u.output_tokens]
}

const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
// The workflow agent transcripts of one session: owner issue and assistant messages of each
function agentsOf(session) {
  const found = []
  for (const p of entries(projects).filter(e => e.isDirectory())) {
    const wfs = join(projects, p.name, session, 'subagents', 'workflows')
    for (const wf of entries(wfs).filter(e => e.isDirectory() && e.name.startsWith('wf_'))) {
      const dir = join(wfs, wf.name)
      for (const f of entries(dir).filter(e => e.isFile() && /^agent-.*\.jsonl$/.test(e.name))) {
        const recs = objects(read(join(dir, f.name)))
        found.push({
          owner: ownerOf(recs),
          msgs: recs.filter(r => r.type === 'assistant' && r.message && typeof r.message === 'object').map(r => r.message),
        })
      }
    }
  }
  return found
}

// Token lines of one issue. A message id counts once; `\ttokens\tunknown` marks missing or unreadable data.
function tokenLines(id, runs, cache) {
  let unknown = runs.some(r => !(typeof r.session === 'string' && r.session))
  const sessions = [...new Set(runs.map(r => r.session).filter(s => typeof s === 'string' && s))]
  const sums = new Map(), seen = new Set()
  for (const s of sessions) {
    if (!cache.has(s)) cache.set(s, agentsOf(s))
    const mine = cache.get(s).filter(a => a.owner === id)
    if (!mine.length) unknown = true
    for (const m of mine.flatMap(a => a.msgs)) {
      const u = usageOf(m)
      if (u === 'bad') { unknown = true; continue }
      if (!u || u.every(n => n === 0)) continue
      if (typeof m.id === 'string') { if (seen.has(m.id)) continue; seen.add(m.id) }
      const model = typeof m.model === 'string' && m.model ? m.model.replace(/[\t\r\n]/g, ' ') : 'unknown'
      const sum = sums.get(model) ?? [0, 0, 0]
      u.forEach((n, i) => { sum[i] += n })
      sums.set(model, sum)
    }
  }
  const lines = [...sums].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([model, [i, r, o]]) => `\ttokens\t${model}\tinput=${i}\tcache_read=${r}\toutput=${o}`)
  if (unknown || !sums.size) lines.push('\ttokens\tunknown')
  return lines
}

function outcome(recs) {
  if (recs.some(r => r.type === 'merged')) return 'merged'
  const last = recs[recs.length - 1]
  if (last && last.type === 'stop') {
    return `stopped: ${typeof last.reason === 'string' ? last.reason.replace(/[\t\r\n]/g, ' ') : 'unknown'}`
  }
  return recs.some(r => r.type === 'pr') ? 'PR' : 'unfinished'
}

function minutes(recs) {
  const t = recs.map(r => (typeof r.ts === 'string' ? Date.parse(r.ts) : NaN)).filter(Number.isFinite)
  return t.length ? String(Math.round((Math.max(...t) - Math.min(...t)) / 60000)) : 'unknown'
}

const out = ['repo\tissue\toutcome\treviews\tfailed\tstuck\tminutes']
const cache = new Map()
for (const repo of args) {
  const state = join(repo, '.claude', 'state')
  const ids = entries(state).filter(e => e.isFile() && e.name.endsWith('.jsonl') && e.name.length > 6)
    .map(e => e.name.slice(0, -6)).sort()
  for (const id of ids) {
    const recs = objects(read(join(state, `${id}.jsonl`)))
    const reviews = recs.filter(r => r.type === 'review')
    out.push([repo, id, outcome(recs), reviews.length, reviews.filter(r => r.pass === false).length,
      recs.filter(r => r.type === 'stuck').length, minutes(recs)].join('\t'))
    out.push(...tokenLines(id, recs.filter(r => r.type === 'run'), cache))
  }
}
console.log(out.join('\n'))
