export const meta = {
  name: 'diplom-merge',
  description: 'Merge the green, reviewed PR of one bead, close the bead, remove the worktree, file follow-ups, recommend the next issue. Usage: /diplom-merge <issue-id>',
  phases: [{ title: 'Check' }, { title: 'Merge' }, { title: 'Clean up' }, { title: 'Next issue' }],
}

const SUMMARY = {
  type: 'object',
  required: ['next', 'run', 'seq', 'tool'],
  properties: {
    next: { type: 'string', enum: ['plan', 'challenge', 'tests', 'decide', 'code', 'review', 'rebase', 'pr', 'watch', 'triage', 'ready', 'merged', 'stop', 'recommend', 'finish', 'merge'] },
    reason: { type: 'string' }, run: { type: 'string' }, seq: { type: 'integer' }, tool: { type: 'string' },
    adhoc: { type: 'boolean' }, worktree: { type: 'string' }, state_file: { type: 'string' }, pr: { type: 'string' }, report: { type: 'string' }, merge_command: { type: 'string' },
  },
}
const id = String(args ?? '').trim()
if (id.length > 64 || !/^[A-Za-z0-9]+(?:(?:[-_]+|\.)[A-Za-z0-9]+)*$/.test(id)) {
  return { status: 'stopped', reason: 'invalid_issue_id', report: 'Usage: /diplom-merge <issue-id>' }
}

let error
async function step(agentType, phaseTitle, prompt, schema = SUMMARY) {
  phase(phaseTitle)
  try { return await agent(prompt, { agentType, phase: phaseTitle, label: phaseTitle.toLowerCase(), schema }) } catch (e) { error = String(e?.message ?? e) }
}
const COPY = 'Return the JSON that the tool printed for your last successful bead.mjs command, not the command you ran: copy next and every other field from that output unchanged. If the command cannot succeed, return next "stop" and the error as reason.'

let s = await step('bead-pr', 'Check', `In the current repository run exactly this command. If the environment variable CLAUDE_CONFIG_DIR is set, put its value in place of ~/.claude; change nothing else.\nnode ~/.claude/skills/bead-state/bead.mjs merge-start ${id}\n${COPY}`)
const cmd = c => `node "${s.tool}" ${c} ${id} ${s.run}`
const mergeCommand = s?.merge_command
if (s?.next === 'merge') {
  if (!/^gh pr merge \d+ --(merge|squash|rebase) --match-head-commit [0-9a-f]{40,64}$/.test(mergeCommand ?? '')) {
    return { status: 'stopped', issue: id, reason: 'bad_merge_command', report: String(mergeCommand) }
  }
  // A plain, visible gh command on purpose: permission rules on "gh pr merge" must see it.
  s = await step('bead-pr', 'Merge', `Issue ${id}, step "merge". From the main checkout run exactly this, once:\n${mergeCommand}\n`
    + 'If it is denied, blocked or fails, do not retry it and do not merge in any other way.\n'
    + `Whatever happened, then run: ${cmd('merged')}  with stdin {"detail": "<the denial or error text, or empty>"}\n${COPY}`)
}
if (s?.next === 'finish') s = await step('bead-pr', 'Clean up', `Issue ${id}, step "finish". From the main checkout run: ${cmd('finish')}\n${COPY}`)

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
  pr: s?.pr, state_file: s?.state_file, report: s?.report,
  next_issue: next ?? (done && !s.adhoc ? 'no recommendation; run bd ready' : undefined),
  what_next: done ? undefined : s?.reason === 'not_merged' && mergeCommand
    ? `If the merge was blocked, run it yourself: ${mergeCommand}\nThen run /diplom-merge ${id} again for the clean-up.`
    : `Fix the cause, then run /diplom-merge ${id} again. It skips what is already done.`,
}
