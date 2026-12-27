export const meta = {
  name: 'jodel-merge',
  description: 'Merge the reviewed branch of one bead into the local base branch: rebase, test, merge, close the bead, remove the worktree, file follow-ups, recommend the next issue. Pushes only when asked. Usage: /jodel-merge <issue-id> [instructions: push, squash, keep the worktree]',
  phases: [{ title: 'Check' }, { title: 'Merge' }, { title: 'Clean up' }, { title: 'Push' }, { title: 'Next issue' }],
}

const SUMMARY = {
  type: 'object',
  required: ['next', 'run', 'seq', 'tool'],
  properties: {
    next: { type: 'string', enum: ['plan', 'challenge', 'tests', 'decide', 'code', 'review', 'rebase', 'ready', 'merged', 'stop', 'recommend', 'finish', 'merge'] },
    reason: { type: 'string' }, run: { type: 'string' }, seq: { type: 'integer' }, tool: { type: 'string' },
    adhoc: { type: 'boolean' }, worktree: { type: 'string' }, state_file: { type: 'string' }, report: { type: 'string' }, commit: { type: 'string' }, base: { type: 'string' },
  },
}
const [, id = '', instructions = ''] = /^(\S*)\s*([\s\S]*)$/.exec(String(args ?? '').trim())
const USAGE = 'Usage: /jodel-merge <issue-id> [instructions]. Instructions can ask to push, to squash into one commit, or to keep the worktree.'
if (id.length > 64 || !/^[A-Za-z0-9]+(?:(?:[-_]+|\.)[A-Za-z0-9]+)*$/.test(id)) {
  return { status: 'stopped', reason: 'invalid_issue_id', report: USAGE }
}

let error
async function step(agentType, phaseTitle, prompt, schema = SUMMARY) {
  phase(phaseTitle)
  try { return await agent(prompt, { agentType, phase: phaseTitle, label: phaseTitle.toLowerCase(), schema }) } catch (e) { error = String(e?.message ?? e) }
}
const COPY = 'Return the JSON that the tool printed for your last successful bead.mjs command, not the command you ran: copy next and every other field from that output unchanged. If the command cannot succeed, return next "stop" and the error as reason.'

// Instructions are only ever turned into these switches, so none of them can skip a check.
let options = { push: false, squash: false, keep: false }
if (instructions) {
  const flag = { type: 'boolean' }
  options = await step('bead-pr', 'Check',
    'Do not run any command. A user gave these instructions for merging a finished branch. Say which switches they ask for: '
    + 'push (push the base branch afterwards), squash (merge as one commit), keep (keep the worktree and branch). '
    + 'Set a switch only when asked for. Put everything that none of them covers, such as opening a PR, force-pushing, skipping tests or another target branch, '
    + `in unsupported, else leave it empty.\n<instructions>\n${instructions}\n</instructions>`,
    { type: 'object', required: ['push', 'squash', 'keep', 'unsupported'], properties: { push: flag, squash: flag, keep: flag, unsupported: { type: 'string' } } })
  if (!options) return { status: 'stopped', issue: id, reason: error ?? 'agent_failed' }
  if (options.unsupported) return { status: 'stopped', issue: id, reason: 'unsupported_instructions', report: `Not supported: ${options.unsupported}\n${USAGE}` }
}

const switches = ['squash', 'keep'].filter(o => options[o]).map(o => ` ${o}`).join('')
let s = await step('bead-pr', 'Check', `In the current repository run exactly this command. If the environment variable CLAUDE_CONFIG_DIR is set, put its value in place of ~/.claude; change nothing else.\nnode ~/.claude/skills/bead-state/bead.mjs merge-start ${id}${switches}\n${COPY}`)
const cmd = c => `node "${s.tool}" ${c} ${id} ${s.run}`
if (s?.next === 'merge') s = await step('bead-pr', 'Merge', `Issue ${id}, step "merge". From the main checkout run: ${cmd('merge')}\n${COPY}`)
if (s?.next === 'finish') s = await step('bead-pr', 'Clean up', `Issue ${id}, step "finish". From the main checkout run: ${cmd('finish')}\n${COPY}`)

// A plain, visible git command on purpose, so that permission rules on "git push" see it.
let push_failed
const pushCommand = s?.base && `git push origin ${s.base}`
if (s?.next === 'recommend' && options.push) {
  const ok = pushCommand && /^git push origin [A-Za-z0-9_][A-Za-z0-9._\/-]*$/.test(pushCommand)
  const r = ok && await step('bead-pr', 'Push', `Issue ${id}, step "push". From the main checkout run exactly this, once:\n${pushCommand}\n`
    + 'If it is denied, blocked or rejected, do not retry it, do not force and do not push in any other way. Say whether it succeeded.',
    { type: 'object', required: ['pushed', 'detail'], properties: { pushed: { type: 'boolean' }, detail: { type: 'string' } } })
  if (!r?.pushed) push_failed = r?.detail || error || 'agent_failed'
  error = undefined
}

let next
if (s?.next === 'recommend' && !s.adhoc) {
  next = await step('bead-planner', 'Next issue',
    `Issue ${id} is merged and closed. Run "bd ready --json --limit 20" in the main checkout and recommend the one issue to do next, with a short reason. Prefer priority, then what ${id} unblocked. Change nothing.`,
    { type: 'object', required: ['issue', 'reason'], properties: { issue: { type: 'string' }, reason: { type: 'string' } } })
}
const done = s?.next === 'recommend'
return {
  status: done ? 'merged' : 'stopped',
  issue: id,
  reason: done ? undefined : error ?? s?.reason ?? (s ? `unexpected_${s.next}` : 'agent_failed'),
  commit: s?.commit, base: s?.base, state_file: s?.state_file, report: s?.report,
  pushed: done && options.push ? !push_failed : undefined,
  next_issue: next ?? (done && !s.adhoc ? 'no recommendation; run bd ready' : undefined),
  what_next: push_failed ? `Merged, but not pushed: ${push_failed}\nRun it yourself: ${pushCommand ?? 'git push'}`
    : done ? (options.push ? undefined : `Not pushed. When you want to: ${pushCommand ?? 'git push'}`)
    : `Fix the cause, then run /jodel-merge ${id} again. It skips what is already done.`,
}
