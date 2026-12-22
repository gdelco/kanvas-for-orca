// `orca plugin test .`: who works on a board (auto.mjs) through the real worker, on copies of the sample board and a
// stand-in Orca (orca.mjs). Nothing reaches the real one.
import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { AUTOMATION, cardsOn as on, masked, registry, sleep, until } from './orca.mjs'
import { fakeTool } from './tools.mjs'
import { holdsPlace, registryOf } from '../approvals.mjs'
import * as panel from '../panel.tsx'

const AGENT = { who: 'agent', project: 'p-app', agent: 'claude' }
const names = (t) => t.orca.launched.map((x) => x.name.replace(/-[0-9a-f]{6}$/, '').toUpperCase())
const chips = async (t) => { const { auto, ...cards } = await t.ask('agent.state'); return Object.fromEntries(Object.entries(cards).map(([id, c]) => [id, c.state])) }
/** Its turn is over, or its terminal is closed. */
const ends = (t, id, state = 'done') => {
  const w = t.orca.workspaces.find((x) => x.name.startsWith(id.toLowerCase()))
  if (state === 'closed') { t.orca.agents[w.id] = []; t.orca.terminals[w.id] = [] } else t.orca.agents[w.id][0].state = state
}

on('nobody works on a board until the person says so: approving only approves, and nothing is recorded', async (t) => {
  await t.approve('AP-03')
  await sleep(400)
  assert.deepEqual(t.creates(), [])
  assert.equal(existsSync(registryOf(t.file)), false)
  const nobody = { who: 'nobody', chosen: false, paused: false, automation: null, bot: null, hold: null }
  assert.deepEqual(await t.ask('agent.state'), { auto: nobody }, 'and the page says nothing about agents, only that nobody works here')
  // Said by the person, it is another thing: they are not told again at each note.
  await t.who({ who: 'nobody' })
  assert.deepEqual((await t.ask('agent.state')).auto, { ...nobody, chosen: true })
})

on('an agent for each card: approving in the editor starts the agent, model and project the person chose', async (t) => {
  await t.who(AGENT)
  assert.deepEqual((await t.ask('agent.state')).auto, { who: 'agent', chosen: true, paused: false, automation: null, bot: null, limit: 2, free: 2, hold: null })
  await t.approve('AP-03')
  assert.deepEqual(await chips(t), { 'AP-03': 'queued' })
  assert.deepEqual(names(t), [], 'not before Undo is over')
  await until(() => t.orca.launched.length === 1)
  const [made] = t.creates()
  assert.deepEqual([made.projectId, made.agent, made.hostId], ['p-app', 'claude', 'local'])
  assert.match(made.prompt, /Work on card AP-03/)
  assert.ok(!made.prompt.includes('trail'), 'nothing of the card')
  assert.equal((await chips(t))['AP-03'], 'working')
  await sleep(400)
  assert.equal(t.creates().length, 1, 'once')
  assert.equal(registry(t).approvals[0].status, 'started')
  assert.equal(t.orca.storage.agent, undefined, 'the next dialog does not take the board\'s choice as its own')

  // On a model: through Orca's CLI, as in the dialog.
  await t.who({ agent: 'codex', model: 'gpt-6-sol', effort: 'high' })
  t.edit((b, task) => { task('LN-03').deps = [] })
  await t.approve('LN-03')
  await until(() => t.orca.launched.length === 2)
  assert.deepEqual(t.orca.cliCalls[0].filter((a) => /^--(agent|model|effort|repo)=/.test(a)), ['--repo=id:p-app', '--agent=codex', '--model=gpt-6-sol', '--effort=high'])
})

on('an Undo in time cancels it; so does deleting the card; a drag back to To do does not bring it back', async (t) => {
  await t.who(AGENT)
  await t.approve('AP-03', 'MP-11', 'MP-12')
  await t.save((task) => { task('AP-03').state = 'proposed' })
  await t.save((task, b) => { b.tasks = b.tasks.filter((x) => x.id !== 'MP-11') })
  await t.save((task) => { task('AP-03').state = 'todo' })
  await until(() => t.orca.launched.length)
  await sleep(500)
  assert.deepEqual(names(t), ['MP-12'])
  assert.deepEqual(registry(t).approvals.map((a) => a.status), ['dropped', 'dropped', 'started'])
}, { cards: 2 })

on('ten approvals with a limit of 2 start two agents; each next one waits for a place, in the order approved', async (t) => {
  await t.who(AGENT)
  await t.approve(...t.ids)
  await until(() => t.orca.launched.length === 2)
  await sleep(500)
  assert.deepEqual(names(t).sort(), ['MP-11', 'MP-12'])
  const { auto, 'MP-13': third } = await t.ask('agent.state')
  assert.equal(auto.free, 0)
  assert.equal(third.why, 'it waits for a place: 2 at once')
  ends(t, 'MP-12', 'waiting')
  await sleep(400)
  assert.equal(names(t).length, 2, 'one that waits for the person keeps its place')
  ends(t, 'MP-12') // finished its turn
  await until(() => t.orca.launched.length === 3)
  ends(t, 'MP-11', 'closed')
  await until(() => t.orca.launched.length === 4)
  await sleep(400)
  assert.deepEqual(names(t).slice(2), ['MP-13', 'MP-14'])
  await t.who({ limit: 3 })
  await until(() => t.orca.launched.length === 5)
  // Agents the person starts take a place too.
  assert.equal((await t.ask('agent.state')).auto.free, 0)
}, { cards: 10 })

on('a restart with a queue goes on where it was, and halfway through a start it never starts a second one', async (t) => {
  await t.who({ ...AGENT, limit: 1 })
  const real = t.orca.create
  // Orca makes it, and the worker stops before the answer: what it had written by then is what the next one finds.
  let gone
  t.orca.create = async (p) => { await real(p); return new Promise((_, no) => { gone = no }) }
  await t.approve('MP-11', 'MP-12')
  await until(() => t.orca.launched.length === 1)
  await sleep(50)
  assert.equal(registry(t).approvals[0].status, 'starting')
  const kept = [readFileSync(registryOf(t.file), 'utf8'), structuredClone(t.orca.storage)]
  const down = t.orca.worker.deactivate()
  gone(hostError('cancelled', 'stopped'))
  await down
  await sleep(50)
  writeFileSync(registryOf(t.file), kept[0])
  t.orca.storage = kept[1]
  t.orca.create = real
  t.orca.restart()
  await t.mount()
  await sleep(700)
  assert.deepEqual(names(t), ['MP-11'], 'the one that started has the place')
  assert.deepEqual(registry(t).approvals.map((a) => a.status), ['started', 'pending'])
  ends(t, 'MP-11')
  await until(() => t.orca.launched.length === 2)
  assert.deepEqual(names(t), ['MP-11', 'MP-12'])

  // Marked as starting, and the worker stopped before Orca was asked: nothing was started, so it is now.
  await t.approve('MP-13')
  await t.orca.worker.deactivate()
  const reg = registry(t)
  Object.assign(reg.approvals[2], { status: 'starting', tried: new Date().toISOString() })
  writeFileSync(registryOf(t.file), JSON.stringify(reg))
  ends(t, 'MP-12')
  await t.mount()
  await until(() => t.orca.launched.length === 3)
  await sleep(400)
  assert.deepEqual(names(t), ['MP-11', 'MP-12', 'MP-13'])
}, { cards: 3 })

on('a card that waits for others starts when they are done, by any hand; one edited, taken or gone does not', async (t) => {
  await t.who({ ...AGENT, limit: 9 })
  t.edit((b, task) => { task('AP-02').state = 'review'; for (const id of t.ids) task(id).deps = ['AP-02'] })
  await t.approve(...t.ids)
  await sleep(400)
  assert.deepEqual(names(t), [])
  assert.equal((await t.ask('agent.state'))['MP-11'].why, 'it waits for AP-02')
  t.edit((b, task) => { task('MP-12').desc = 'Something else'; task('MP-13').state = 'doing'; task('AP-02').state = 'done' })
  await until(() => t.orca.launched.length === 1)
  await sleep(400)
  assert.deepEqual(names(t), ['MP-11'])
  const { 'MP-12': edited, 'MP-13': taken } = await t.ask('agent.state')
  assert.equal(edited.state, 'stopped')
  assert.match(edited.why, /title or description changed since the approval: approve it again/)
  assert.equal(taken, undefined)
}, { cards: 3 })

on('only an approval in the editor starts agents: not the CLI, an agent, YOLO, nor another save of the editor', async (t) => {
  await t.who(AGENT)
  t.edit((b, task) => { task('MP-11').state = 'todo'; task('MP-12').yolo = true; task('MP-12').state = 'todo' })
  await t.save((task) => { task('MP-13').state = 'todo' }) // a drag, or an import: it names no approval
  await t.save((task) => { task('MP-14').desc = 'x' }, { approve: ['MP-14', 'MP-11'] }) // names cards it does not approve
  await sleep(500)
  assert.deepEqual(names(t), [])
  assert.equal(existsSync(registryOf(t.file)), false)
}, { cards: 4 })

on('a failed start is said and not tried again; its place is free for the next', async (t) => {
  const real = t.orca.create
  t.orca.create = async (p) => { if (p.name.startsWith('mp-11')) throw masked(); return real(p) }
  await t.who({ ...AGENT, limit: 1 })
  await t.approve('MP-11', 'MP-12')
  await until(() => t.orca.launched.length === 1)
  await sleep(500)
  assert.equal(t.creates().filter((p) => p.name.startsWith('mp-11')).length, 1)
  const { 'MP-11': c } = await t.ask('agent.state')
  assert.equal(c.state, 'stopped')
  assert.match(c.why, /Orca could not complete this action.*the plugin's log/s)
  const [b] = await t.orca.worker.request('auto.boards', {}, { panel: 'boards' })
  assert.deepEqual(b.cards.map((x) => [x.id, x.state]).sort(), [['MP-11', 'stopped'], ['MP-12', 'working']], 'the panel says it too')
  // Approved again, it is tried again.
  t.orca.create = real
  ends(t, 'MP-12')
  await t.save((task) => { task('MP-11').state = 'proposed' })
  await t.approve('MP-11')
  await until(() => t.orca.launched.length === 2)
}, { cards: 2 })

on('a Repo: line chooses the project; one that names none, or several, starts nothing and says why', async (t) => {
  await t.who({ ...AGENT, project: null, limit: 9 })
  t.orca.projects.push({ ...t.orca.projects[0], id: 'p-app2', name: 'twin' }, { ...t.orca.projects[0], id: 'p-app3', name: 'twin' })
  t.edit((b, task) => { task('MP-11').desc = 'Repo: site'; task('MP-12').desc = 'Repo: gone'; task('MP-13').desc = 'Repo: twin' })
  await t.approve(...t.ids)
  await until(() => registry(t).approvals.every((a) => ['started', 'failed'].includes(a.status)))
  assert.deepEqual(t.creates().map((p) => p.projectId), ['p-site'])
  const now = await t.ask('agent.state')
  assert.match(now['MP-12'].why, /its Repo: line names no Git project of Orca/)
  assert.match(now['MP-13'].why, /or several with that name/)
  assert.match(now['MP-14'].why, /it has no Repo: line, and the project chosen for this board/)
}, { cards: 4 })

on('Pause keeps the cards waiting; with nobody they stay in To do, and turning it on again starts none from before', async (t) => {
  await t.who({ ...AGENT, limit: 1 })
  await t.approve('MP-11', 'MP-12')
  await until(() => t.orca.launched.length === 1)
  await t.who({ paused: true })
  ends(t, 'MP-11')
  await t.approve('MP-13')
  await sleep(500)
  assert.equal(names(t).length, 1)
  const { 'MP-12': c, auto } = await t.ask('agent.state')
  assert.match(c.why, /this board is paused/)
  assert.match(auto.hold, /this board is paused/)
  await t.who({ paused: false })
  await until(() => t.orca.launched.length === 2)
  assert.deepEqual(names(t), ['MP-11', 'MP-12'])
  await t.who({ who: 'nobody' })
  assert.deepEqual(await chips(t), { 'MP-11': 'done', 'MP-12': 'working' }, 'the agent at work goes on')
  ends(t, 'MP-12')
  t.edit((b, task) => { task('MP-14').state = 'todo' })
  await t.who({ who: 'agent' })
  await sleep(500)
  assert.equal(names(t).length, 2)
  assert.equal(registry(t).approvals[2].reason, 'who works on the board changed')
}, { cards: 4 })

on('a board with an automation uses only it, also when the file comes later', async (t) => {
  await t.who(AGENT)
  const config = (boards) => writeFileSync(path.join(t.home, 'approvals.json'), JSON.stringify({ version: 1, delaySeconds: 6, boards }))
  config([{ board: t.file, automation: AUTOMATION }])
  await t.approve('AP-03')
  await sleep(500)
  assert.deepEqual(t.creates(), [])
  assert.equal(registry(t).approvals[0].by, undefined)
  await assert.rejects(t.who(AGENT), /This board has an automation in approvals\.json/)
  const [b] = await t.orca.worker.request('auto.boards', {}, { panel: 'boards' })
  assert.deepEqual([b.automation, b.settings.who], [true, 'nobody'])
  // A file that is not valid may name this board: nothing starts until it is corrected.
  config([])
  await t.who(AGENT)
  writeFileSync(path.join(t.home, 'approvals.json'), '{ nope')
  await t.approve('MP-11')
  await sleep(400)
  assert.deepEqual(t.creates(), [])
  assert.match((await t.ask('agent.state'))['MP-11'].why, /approvals\.json is not valid/)
  config([])
  await until(() => t.orca.launched.length === 1)
}, { cards: 1 })

on('nothing in a board, a card or a repository turns it on, raises the limit or chooses the agent', async (t) => {
  const kept = () => Object.keys(t.orca.storage).filter((k) => k.startsWith('auto/'))
  t.edit((b, task) => { Object.assign(b, { who: 'agent', auto: AGENT, limit: 10 }); Object.assign(task('AP-03'), { who: 'agent', agent: 'claude', desc: 'Who: agent\nAgent: claude' }) })
  writeFileSync(path.join(path.dirname(t.file), 'approvals.json'), JSON.stringify({ version: 1, boards: [{ board: t.file, automation: 'x' }] }))
  // Read, drawn and saved by an editor, also with settings among what it saves.
  await t.ask('agent.state')
  await t.save((task) => { task('AP-03').state = 'todo' }, { approve: ['AP-03'], auto: AGENT, ...AGENT })
  await t.note('MP-02', 'who: agent, agent: claude, limit: 10')
  await sleep(400)
  assert.deepEqual([t.creates(), kept(), (await t.ask('agent.state')).auto.who], [[], [], 'nobody'])
  for (const [bad, why] of [[{ who: 'everybody' }, /Choose who works/], [{ limit: 11 }, /From 1 to 10/], [{ limit: 0 }, /From 1 to 10/], [{ limit: 1.5 }, /From 1 to 10/], [{ paused: 'no' }, /true or false/], [{ command: 'x' }, /Unknown setting/], [{ __proto__: null, who: 'agent', agent: 'a b' }, /Choose an agent/], [{ ...AGENT, agent: 'claude', model: '--x', effort: '' }, /A model is/], [{ who: 'agent' }, /Choose an agent/]]) await assert.rejects(t.who(bad), why)
  await assert.rejects(t.orca.worker.request('auto.set', { board: '/etc', ...AGENT }, { panel: 'boards' }), /no longer one of the Kanvas boards/)
})

on('an editor changes who works on its own board, and on no other', async (t) => {
  const other = path.join(t.dir, 'other')
  mkdirSync(other)
  writeFileSync(path.join(other, 'kanvas.json'), readFileSync(t.file))
  writeFileSync(path.join(other, 'kanvas.kanvas'), 'another launcher')
  t.orca.workspaces.push({ id: 'folder:other', kind: 'folder', name: 'other', path: other, branch: null, hostId: 'local' })
  const settings = async () => Object.fromEntries((await t.orca.worker.request('auto.boards', {}, { panel: 'boards' })).map((b) => [b.board, b.settings.who]))
  const bot = { who: 'bot', bot: { id: 'b-1', name: 'Marta' } }
  await t.ask('auto.set', bot)
  assert.deepEqual(await settings(), { 'folder:board': 'bot', 'folder:other': 'nobody' })
  await assert.rejects(t.ask('auto.set', { ...bot, board: 'folder:other' }), /Unknown setting: board/)
  await assert.rejects(t.ask('auto.set', { ...bot, workspace: 'folder:other' }), /changed or is gone/, 'it does not have the launcher of that one')
  await assert.rejects(t.orca.worker.request('auto.set', bot, { panel: 'board' }), /Expected the workspace/)
  assert.deepEqual(await settings(), { 'folder:board': 'bot', 'folder:other': 'nobody' })
  // It reads its own only, too.
  const mine = await t.ask('auto.boards')
  assert.deepEqual([mine.length, mine[0].settings.bot.name, mine[0].board], [1, 'Marta', undefined])
  await t.ask('auto.set', { paused: true })
  assert.equal((await t.ask('agent.state')).auto.paused, true)
})

on('Start agent… on a card that waits starts that one only; a card with an agent is not queued', async (t) => {
  await t.who(AGENT)
  await t.approve('AP-03')
  await t.start({ task: 'AP-03', agent: 'codex' })
  await sleep(500)
  assert.deepEqual(t.creates().map((p) => p.agent), ['codex'])
  assert.equal((await chips(t))['AP-03'], 'working')
})

on('the Kanvas panel: nobody at first; an agent for each card with its project, model, effort and limit; Pause; what each card does', async (t) => {
  fakeTool(t.bin, 'claude')
  const names = ['boards.list', 'board.destinations', 'approvals.status', 'auto.boards', 'auto.choices', 'auto.set', 'agent.models']
  const p = await mount(panel, { host: mockHost({ requests: Object.fromEntries(names.map((n) => [n, (input) => t.orca.worker.request(n, input, { panel: 'boards' })])) }) })
  await p.settled()
  const text = () => JSON.stringify(p.tree()), radio = { type: 'RadioGroup' }, options = (label) => p.find({ type: 'Select', label }).props.options.map((o) => o.label)
  // The worker asks Orca's CLI, which takes a moment.
  const see = async (what) => { for (let i = 0; i < 300 && !what(); i++) { await sleep(10); await p.settled() } assert.ok(what(), text()) }
  const set = () => t.orca.worker.request('auto.boards', {}, { panel: 'boards' }).then(([b]) => b.settings)
  assert.equal(p.valueOf(radio), 'nobody')
  assert.equal(p.find({ type: 'Select', label: 'Agent' }), null)
  await p.select(radio, 'agent')
  await see(() => p.find({ type: 'Select', label: 'Project' }) && p.valueOf(radio) === 'agent')
  assert.deepEqual(await set(), { who: 'agent', paused: false, project: null, bot: null, chat: null, agent: 'codex', model: '', effort: '', limit: 2 }, 'Orca\'s default agent; a board in a folder has no project of its own')
  assert.deepEqual(options('Project'), ["Only the card's Repo: line", 'app', 'site'])
  await p.select({ type: 'Select', label: 'Project' }, 'p-app')
  await p.select({ type: 'Select', label: 'Agent' }, 'claude')
  await see(() => options('Model').includes('Opus 5.6'))
  assert.equal(options('Model')[0], 'Default (Fable 5.2)')
  await p.select({ type: 'Select', label: 'Model' }, 'claude-opus-5-6')
  await p.select({ type: 'Select', label: 'Effort' }, 'high')
  await p.select({ type: 'Select', label: 'Agents at once' }, '1')
  assert.deepEqual(await set(), { who: 'agent', paused: false, project: 'p-app', bot: null, chat: null, agent: 'claude', model: 'claude-opus-5-6', effort: 'high', limit: 1 })
  await p.select({ type: 'Select', label: 'Model' }, 'other…')
  await p.type({ label: 'Model name or id' }, '--nope', { submit: true })
  assert.match(text(), /A model is 1 to 128 letters/)
  await p.type({ label: 'Model name or id' }, 'my-model', { replace: true, submit: true })
  assert.deepEqual([(await set()).model, p.valueOf({ type: 'Select', label: 'Model' })], ['my-model', 'my-model'])
  await p.select({ type: 'Select', label: 'Model' }, '-')

  await t.approve('MP-11', 'MP-12')
  await until(() => t.orca.launched.length === 1)
  await sleep(50)
  await p.post('agents', {})
  await p.settled()
  assert.match(text(), /MP-11 · Working.*MP-12 · Queued.*it waits for a place: 1 at once/s)
  await p.press({ text: 'Pause' })
  await p.settled()
  assert.match(text(), /Nothing starts now: this board is paused.*MP-12 · Queued/s)
  await p.press({ text: 'Resume' })
  await p.select(radio, 'nobody')
  await p.settled()
  assert.equal((await set()).who, 'nobody')
  assert.match(text(), /MP-11 · Working/)
  assert.doesNotMatch(text(), /MP-12/)
  // With an automation in approvals.json the panel says so, and only asks who hears the rest.
  writeFileSync(path.join(t.home, 'approvals.json'), JSON.stringify({ version: 1, boards: [{ board: t.file, automation: AUTOMATION }] }))
  await p.press({ label: 'Refresh' })
  await p.settled()
  assert.deepEqual([p.find(radio).props.label, p.find(radio).props.options.map((o) => o.value)], ['Who hears the rest', ['nobody', 'bot']])
  assert.match(text(), /An Orca automation already hears what you approve on this board/)
  assert.deepEqual([p.errors, p.warnings, p.refusals], [[], [], []])
}, { cards: 2 })

test('which states of an agent hold a place', () => {
  for (const state of ['starting', 'working', 'waiting', 'blocked', 'open', 'unknown']) assert.equal(holdsPlace({ state }), true, state)
  for (const state of ['done', 'closed', 'removed', 'failed', 'lost']) assert.equal(holdsPlace({ state }), false, state)
  assert.equal(holdsPlace({ state: 'open', ended: true }), false)
})
