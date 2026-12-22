// `orca plugin test .`: with an agent for each card, what a person answers on a card reaches the agent that this plugin
// started on it, through the real worker and a stand-in Orca (orca.mjs), which gives mail to agents as the real one does.
import { assert } from 'orca/testing'
import { readFileSync, writeFileSync } from 'node:fs'
import { cardsOn as on, registry, sleep, until } from './orca.mjs'

const AGENT = { who: 'agent', project: 'p-app', agent: 'claude' }
const how = async (t, id) => (await t.ask('agent.state'))[id]?.how
const says = async (t, id, re) => { for (let i = 0; i < 200; i++) { if (re.test(await how(t, id))) return; await sleep(20) } assert.fail(`${id}: ${await how(t, id)}`) }
const row = (t, id) => { const w = t.orca.workspaces.find((x) => x.name.startsWith(id.toLowerCase())); return { w, agent: t.orca.agents[w.id].at(-1) } }
const turnEnds = (t, id) => Object.assign(row(t, id).agent, { state: 'done', stateStartedAt: Date.now() })
/** An agent on this card that asked something and ended its turn. */
async function asked(t, id) {
  const n = t.orca.launched.length
  await t.approve(id)
  await until(() => t.orca.launched.length > n)
  await sleep(100)
  await t.ask('agent.state')
  t.asks(id)
  turnEnds(t, id)
}

on('a reply to an agent that ended its turn: it is told once, with a fixed text, and goes on', async (t) => {
  await t.who(AGENT)
  await asked(t, 'MP-11')
  await t.note('MP-11', 'Secret reply')
  assert.equal(await how(t, 'MP-11'), 'It goes on with what you wrote in a few seconds')
  await t.note('MP-11', 'And a second one')
  await until(() => t.orca.told.length)
  await sleep(600)
  const [m] = t.orca.told
  assert.deepEqual([t.orca.told.length, m.to, m.subject, m.state], [1, row(t, 'MP-11').agent.terminalId, 'Kanvas: MP-11', 'done'])
  assert.match(m.body, /^Card MP-11 of the Kanvas board: a person replied to your question on it\.\n- Read it: `kanvas --board \S+ show MP-11`/)
  assert.ok(!/secret|second/i.test(m.body))
  assert.deepEqual(registry(t).approvals.map((a) => a.status), ['started', 'started', 'started'])
  assert.equal(await how(t, 'MP-11'), undefined)
  // Sent back from Review: the same agent again.
  t.edit((b, task) => { task('MP-11').state = 'review' })
  turnEnds(t, 'MP-11')
  await t.sendBack('MP-11')
  await until(() => t.orca.told.length === 2)
  assert.match(t.orca.told[1].body, /a person sent it back from Review/)
  assert.deepEqual([t.orca.again, t.creates().length], [[], 1], 'and no other agent')
}, { cards: 1 })

on('at work or asking for a permission: it is told when its turn ends, never before', async (t) => {
  await t.who(AGENT)
  await asked(t, 'MP-11')
  for (const state of ['working', 'waiting', 'blocked']) {
    row(t, 'MP-11').agent.state = state
    if (state === 'working') await t.note('MP-11')
    await sleep(400)
    assert.equal(t.orca.told.length, 0, state)
    assert.equal(await how(t, 'MP-11'), 'It goes on with what you wrote when its turn ends')
  }
  turnEnds(t, 'MP-11')
  await until(() => t.orca.told.length === 1)
}, { cards: 1 })

for (const [what, leave] of [
  ['its terminal is a shell now', (t, id) => { const { w } = row(t, id); t.orca.agents[w.id] = [] }],
  ['its terminal is closed', (t, id) => { const { w } = row(t, id); t.orca.agents[w.id] = []; t.orca.terminals[w.id] = [] }],
]) on(`the agent ended (${what}): nothing is sent there, and one like it goes on in the same workspace`, async (t) => {
  await t.who(AGENT)
  await asked(t, 'MP-11')
  leave(t, 'MP-11')
  await t.note('MP-11', 'Secret reply')
  await until(() => t.orca.again.length)
  await sleep(500)
  assert.deepEqual([t.orca.told, t.orca.again.length, t.creates().length], [[], 1, 1])
  const [a] = t.orca.again
  assert.deepEqual([a.workspaceId, a.agent], [row(t, 'MP-11').w.id, 'claude'])
  assert.match(a.prompt, /^Go on with card MP-11 of a Kanvas board\. Another agent worked on it in this workspace.*a person replied to its question on it\./)
  assert.ok(!/secret/i.test(a.prompt))
  assert.equal(await how(t, 'MP-11'), 'It is a new agent: the one before had ended')
  // It is this card's agent now.
  turnEnds(t, 'MP-11')
  t.asks('MP-11')
  await t.note('MP-11')
  await until(() => t.orca.told.length === 1)
  assert.equal(t.orca.told[0].to, row(t, 'MP-11').agent.terminalId)
}, { cards: 1 })

on('the agent ends just as it is told: Orca keeps the message, and one like it goes on', async (t) => {
  await t.who(AGENT)
  await asked(t, 'MP-11')
  t.orca.deaf = true // it does not read it
  await t.note('MP-11')
  await until(() => t.orca.told.length)
  await says(t, 'MP-11', /^It was told what you wrote/)
  await sleep(300)
  assert.equal(registry(t).approvals[1].status, 'told')
  const { w } = row(t, 'MP-11')
  t.orca.agents[w.id] = []
  await until(() => t.orca.again.length)
  await sleep(300)
  assert.deepEqual([t.orca.told.length, t.orca.again.length, registry(t).approvals[1].status], [1, 1, 'started'])
}, { cards: 1 })

on('a workspace that is gone, a failure and an agent started elsewhere: nobody goes on, and the card says why', async (t) => {
  await t.who(AGENT)
  await asked(t, 'MP-11')
  const { w } = row(t, 'MP-11')
  t.orca.workspaces.splice(t.orca.workspaces.indexOf(w), 1)
  await t.note('MP-11')
  await says(t, 'MP-11', /^It was not told what you wrote: the workspace of its agent no longer exists/)
  // Started by hand or by someone else: this plugin knows of no agent there.
  t.asks('MP-12')
  await t.note('MP-12')
  await sleep(400)
  assert.deepEqual([t.orca.told, t.orca.again], [[], []])
  assert.ok(!registry(t).approvals.some((a) => a.task === 'MP-12'))
  await asked(t, 'MP-13')
  const { w: x } = row(t, 'MP-13')
  t.orca.agents[x.id] = []
  t.orca.launch = async () => { throw Object.assign(new Error('Orca could not complete this action'), { code: 'action_failed' }) }
  await t.note('MP-13')
  await says(t, 'MP-13', /^It was not told what you wrote: Orca could not complete this action/)
  await sleep(300)
  assert.equal(t.orca.worker.host.callsOf('agent.launch').length, 1, 'not again by itself')
}, { cards: 3 })

on('a restart just after a reply, or with the answer of Orca lost: it reaches the agent once', async (t) => {
  await t.who(AGENT)
  await asked(t, 'MP-11')
  await t.note('MP-11')
  await t.orca.worker.deactivate()
  await t.mount()
  await until(() => t.orca.told.length)
  await sleep(400)
  assert.equal(t.orca.told.length, 1)
  // Lost: the same request again, which Orca knows.
  t.asks('MP-11')
  turnEnds(t, 'MP-11')
  Object.assign(t.orca, { lose: 1, deaf: true })
  await t.note('MP-11')
  await until(() => t.orca.sends === 3)
  await sleep(300)
  assert.equal(t.orca.told.length, 2)
  // Stopped between Orca's answer and the registry.
  await t.orca.worker.deactivate()
  const reg = registry(t)
  reg.approvals[2].status = 'starting'
  writeFileSync(t.registry, JSON.stringify(reg))
  await t.mount()
  await sleep(500)
  assert.deepEqual([t.orca.told.length, t.orca.again.length, registry(t).approvals[2].status], [2, 0, 'told'])
  // Orca closed before the agent read it, and opened again: its terminal is another one, so it is told there.
  t.orca.deaf = false
  await t.orca.worker.deactivate()
  t.orca.restart()
  await t.mount()
  await until(() => t.orca.told.length === 3)
  await sleep(400)
  assert.deepEqual([t.orca.told.length, registry(t).approvals[2].status], [3, 'started'])
}, { cards: 1 })

on('just after Orca opens, an agent that is not there yet may be coming back: no other one starts at once', async (t) => {
  await t.who(AGENT)
  await asked(t, 'MP-11')
  const { w, agent } = row(t, 'MP-11')
  await t.orca.worker.deactivate()
  t.orca.agents[w.id] = []
  await t.mount()
  await t.note('MP-11')
  await sleep(500)
  assert.deepEqual([t.orca.told, t.orca.again], [[], []])
  t.orca.agents[w.id] = [agent]
  await until(() => t.orca.told.length === 1)
}, { cards: 1, back: 5000 })

on('the limit counts them too; Undo, Pause and a change of who works on the board; notes by hand or by agents', async (t) => {
  await t.who({ ...AGENT, limit: 1 })
  await asked(t, 'MP-11')
  await t.approve('MP-12')
  await until(() => t.orca.launched.length === 2)
  await t.note('MP-11')
  await sleep(400)
  assert.equal(await how(t, 'MP-11'), 'It goes on with what you wrote when there is a place: 1 at once')
  assert.equal(t.orca.told.length, 0)
  turnEnds(t, 'MP-12')
  await until(() => t.orca.told.length === 1)
  await sleep(300)
  turnEnds(t, 'MP-11')
  // An Undo, or the note deleted, in time.
  t.edit((b, task) => { task('MP-12').state = 'review' })
  await t.sendBack('MP-12')
  await t.save((task) => { task('MP-12').state = 'review'; task('MP-12').notes.pop() })
  // Only a note, one by an agent, and one that a save does not name.
  t.edit((b, task) => { task('MP-11').notes.push({ at: new Date().toISOString(), by: 'claude', text: 'x' }) })
  await t.note('MP-11', 'just a note')
  await sleep(400)
  assert.equal(t.orca.told.length, 1)
  await t.who({ paused: true })
  t.asks('MP-11')
  await t.note('MP-11')
  await sleep(300)
  assert.match(await how(t, 'MP-11'), /^It is not told what you wrote yet: this board is paused/)
  await t.who({ who: 'nobody' })
  await t.who({ who: 'agent', paused: false })
  await sleep(400)
  assert.equal(t.orca.told.length, 1)
}, { cards: 2 })

on('an agent on a chosen model goes on with it, through Orca\'s CLI', async (t) => {
  await t.who({ ...AGENT, model: 'claude-opus-5-6', effort: 'high' })
  await asked(t, 'MP-11')
  const { w } = row(t, 'MP-11')
  t.orca.agents[w.id] = []
  await t.who({ model: '', effort: '' }) // for the next cards
  await t.note('MP-11')
  await until(() => t.orca.again.length)
  assert.deepEqual(t.orca.cliCalls.at(-1).slice(0, 7), ['agent', 'launch', `--worktree=path:${w.path}`, '--agent=claude', '--model=claude-opus-5-6', '--effort=high', '--surface=terminal'])
  await sleep(200)
  assert.ok(readFileSync(t.registry, 'utf8').includes('"started"'))
}, { cards: 1 })
