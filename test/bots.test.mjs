// `orca plugin test .`: a bot that works on a board (bots.mjs), through the real worker, on copies of the sample board and
// a stand-in Orca with its mail for bots (orca.mjs). Each bot is a fake: it claims with the receiver, as the message says.
import { assert, mockHost, mount } from 'orca/testing'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { AUTOMATION, cardsOn as on, registry, sleep, until } from './orca.mjs'
import { receiverFile } from '../approvals.mjs'
import * as panel from '../panel.tsx'

const BOT = { who: 'bot', bot: { id: 'b-1', name: 'Marta' } }
const mails = (t) => t.orca.mail
const see = async (t, id) => { const { [id]: c } = await t.ask('agent.state'); return c && [c.state, c.why] }
const shows = async (t, id, state) => { for (let i = 0; i < 200; i++) { if ((await see(t, id))?.[0] === state) return; await sleep(20) } assert.fail(`${id} is ${await see(t, id)}, not ${state}`) }
/** What the bot runs: the commands of the message, from another folder. */
const run = (t, ...args) => new Promise((resolve) => execFile(process.execPath, [receiverFile(), ...args], { cwd: t.app, env: { ...process.env } }, (err, out) => resolve({ code: err?.code ?? 0, ...JSON.parse(out) })))
const claim = (t, id, ...rest) => run(t, ...(rest.length ? rest : ['claim', id, '--board', t.file]))

on('a bot: one message with what was approved, in one chat of this board, and nothing else of the board', async (t) => {
  t.edit((b, task) => { b.title = 'Secret title'; task('MP-11').title = 'Secret card'; task('MP-11').desc = 'Secret words' })
  await t.who(BOT)
  assert.deepEqual((await t.ask('agent.state')).auto, { who: 'bot', chosen: true, paused: false, automation: null, bot: 'Marta', hold: null })
  assert.equal(existsSync(receiverFile()), false, 'nothing is written before there is something to say')
  await t.approve('MP-11')
  await t.approve('MP-12')
  assert.deepEqual(await see(t, 'MP-11'), ['queued', 'in a few seconds'])
  assert.equal(mails(t).length, 0, 'not before Undo is over')
  await until(() => mails(t).length)
  const [m] = mails(t)
  assert.deepEqual([m.bot, m.type, m.from, m.subject], ['b-1', 'handoff', 'kanvas', `Kanvas: ${path.basename(t.dir)}`])
  assert.match(m.body, /\nApproved: MP-11, MP-12\n/)
  assert.ok(m.body.includes(t.file) && !/secret/i.test(m.body), m.body)
  await sleep(400)
  assert.equal(t.orca.sends, 1)
  assert.deepEqual([t.creates(), await see(t, 'MP-11')], [[], ['sent', 'was told about this card and has not taken it yet']], 'the plugin starts no agent')
  // Claimed once, from any folder, with no config file.
  const got = await claim(t, m.claim)
  assert.deepEqual([got.code, got.ready, got.skipped], [0, ['MP-11', 'MP-12'], []])
  assert.deepEqual([(await claim(t, m.claim)).code, (await claim(t, '11111111-2222-4333-8444-555555555555')).code], [3, 2])
  // The next one goes to the same chat, also after a restart.
  await t.orca.worker.deactivate()
  await t.mount()
  await t.approve('MP-13')
  await until(() => mails(t).length === 2)
  assert.deepEqual([mails(t)[1].chat, t.orca.chats.length], [m.chat, 2])
}, { cards: 3 })

on('Undo in time sends nothing; a card that changed after its approval is skipped by the claim', async (t) => {
  await t.who(BOT)
  await t.approve('MP-11')
  await t.save((task) => { task('MP-11').state = 'proposed' })
  await sleep(500)
  assert.equal(t.orca.sends, 0)
  await t.approve('MP-12', 'MP-13', 'MP-14')
  await until(() => mails(t).length)
  t.edit((b, task) => { task('MP-12').desc = 'Something else'; task('MP-13').state = 'doing' })
  const got = await claim(t, mails(t)[0].claim)
  assert.deepEqual([got.ready, got.skipped.map((s) => s.why)], [['MP-14'], ['title or description changed since the approval', 'state is doing']])
  // Edited before it is sent, the person is told; one that waits for others goes when they are done.
  t.edit((b, task) => { task('AP-02').state = 'review'; task('MP-15').deps = ['AP-02'] })
  await t.approve('MP-15', 'MP-16')
  t.edit((b, task) => { task('MP-16').desc = 'x' })
  await shows(t, 'MP-16', 'stopped')
  assert.deepEqual(await see(t, 'MP-15'), ['queued', 'it waits for AP-02'])
  assert.equal(mails(t).length, 1)
  t.edit((b, task) => { task('AP-02').state = 'done' })
  await until(() => mails(t).length === 2)
  assert.match(mails(t)[1].body, /\nApproved: MP-15\n/)
}, { cards: 6 })

on('only the person in the editor: not the CLI, an agent, YOLO nor a drag', async (t) => {
  await t.who(BOT)
  t.edit((b, task) => { task('MP-11').state = 'todo'; task('MP-12').yolo = true; task('MP-12').state = 'todo' })
  await t.save((task) => { task('MP-13').state = 'todo' })
  await t.save((task) => { task('MP-14').desc = 'x' }, { approve: ['MP-14', 'MP-11'] })
  await sleep(500)
  assert.equal(t.orca.sends, 0)
}, { cards: 4 })

on('a bot that is paused: the board says so and keeps the message, which goes when the bot is back', async (t) => {
  t.orca.bots[0].paused = true
  await t.who(BOT)
  await t.approve('MP-11')
  await shows(t, 'MP-11', 'unsent')
  assert.equal((await see(t, 'MP-11'))[1], 'Marta is paused in Orca')
  assert.match(t.orca.worker.host.callsOf('statusBar.update').at(-1).tooltip, /MP-11 not sent: Marta is paused in Orca\. Click to try again/)
  // What is approved meanwhile goes in the same message. An Undo still cancels.
  await t.approve('MP-12', 'MP-13')
  await t.save((task) => { task('MP-13').state = 'proposed' })
  await sleep(400)
  assert.equal(mails(t).length, 0)
  await t.orca.worker.deactivate()
  await t.mount()
  t.orca.bots[0].paused = false
  await until(() => mails(t).length)
  await sleep(500)
  assert.deepEqual(mails(t).map((m) => /Approved: (.*)/.exec(m.body)[1]), ['MP-11, MP-12'])
  assert.deepEqual(registry(t).approvals.map((a) => a.error), [undefined, undefined, undefined])
  assert.doesNotMatch(JSON.stringify(t.orca.worker.host.callsOf('statusBar.update').at(-1)), /not sent/)
}, { cards: 3, retry: 300 })

on('a bot that is gone: the board says so; with another one chosen, what waits goes there', async (t) => {
  await t.who(BOT)
  t.orca.bots.shift()
  await t.approve('MP-11')
  await shows(t, 'MP-11', 'unsent')
  assert.match((await see(t, 'MP-11'))[1], /^Marta is no longer one of your bots in Orca; choose another one/)
  await t.who({ bot: { id: 'b-2', name: 'Otis' } })
  await until(() => mails(t).length)
  await sleep(300)
  assert.deepEqual(mails(t).map((m) => m.bot), ['b-2'])
}, { cards: 1 })

on('an answer that is lost, or a stop before it: sent again as the same request, it arrives once', async (t) => {
  await t.who(BOT)
  t.orca.lose = 1
  await t.approve('MP-11')
  await shows(t, 'MP-11', 'unsent')
  assert.equal(mails(t).length, 1, 'it had arrived')
  await until(() => t.orca.sends === 2)
  await sleep(500)
  assert.deepEqual([mails(t).length, t.orca.sends, (await see(t, 'MP-11'))[0]], [1, 2, 'sent'])
  const chat = mails(t)[0].chat
  // Stopped between the message on disk and Orca's answer.
  await t.approve('MP-12')
  await until(() => mails(t).length === 2)
  await sleep(100)
  await t.orca.worker.deactivate()
  const reg = registry(t)
  reg.messages[1].status = 'sending'
  writeFileSync(t.registry, JSON.stringify(reg))
  await t.mount()
  await until(() => t.orca.sends === 4)
  await sleep(300)
  assert.deepEqual(mails(t).map((m) => m.chat), [chat, chat])
}, { cards: 2, retry: 300 })

on('the chat was closed: a new one of this board, at once; a chat of the bot can be chosen', async (t) => {
  await t.who({ ...BOT, chat: 'c-old' })
  await t.approve('MP-11')
  await until(() => mails(t).length)
  assert.equal(mails(t)[0].chat, 'c-old')
  t.orca.chats[0].closed = true
  await t.approve('MP-12')
  await until(() => mails(t).length === 2)
  await t.approve('MP-13')
  await until(() => mails(t).length === 3)
  assert.notEqual(mails(t)[1].chat, 'c-old')
  assert.equal(mails(t)[2].chat, mails(t)[1].chat)
}, { cards: 3 })

on('changing who works on the board with things waiting: nothing is done twice', async (t) => {
  await t.who(BOT)
  await t.approve('MP-11')
  await until(() => mails(t).length)
  await t.approve('MP-12')
  await t.who({ who: 'agent', project: 'p-app', agent: 'claude' })
  await sleep(500)
  assert.deepEqual([mails(t).length, t.creates().length, registry(t).approvals[1].reason], [1, 0, 'who works on the board changed'])
  // MP-11 is still the bot's; started here first, the claim leaves it.
  await t.start({ task: 'MP-11' })
  assert.equal((await claim(t, mails(t)[0].claim)).code, 2, 'nothing to do')
  // The bot has it: Start agent… says so.
  await t.who(BOT)
  await t.approve('MP-13')
  await until(() => mails(t).length === 2)
  await claim(t, mails(t)[1].claim)
  await assert.rejects(t.start({ task: 'MP-13' }), /Marta already has MP-13/)
  // Approved again before it was claimed: only the last one counts.
  await t.approve('MP-14')
  await until(() => mails(t).length === 3)
  await t.save((task) => { task('MP-14').state = 'proposed' })
  await t.approve('MP-14')
  await until(() => mails(t).length === 4)
  assert.deepEqual([(await claim(t, mails(t)[2].claim)).ready, (await claim(t, mails(t)[3].claim)).ready], [[], ['MP-14']])
  // Paused, it waits; with nobody, it ends there.
  await t.who({ paused: true })
  await t.approve('MP-15')
  await sleep(400)
  assert.deepEqual(await see(t, 'MP-15'), ['queued', 'this board is paused in the Kanvas panel'])
  await t.who({ who: 'nobody' })
  await t.who({ who: 'bot', paused: false })
  await sleep(400)
  assert.equal(mails(t).length, 4)
}, { cards: 5 })

on('replies, cards sent back and notes: one message for all that is done in a row, which says what happened, never what was written', async (t) => {
  await t.who(BOT)
  t.asks('MP-11')
  t.edit((b, task) => { task('MP-12').state = 'review'; task('MP-13').state = 'review' })
  await t.note('MP-11', 'Secret reply')
  await t.note('MP-11', 'Secret second reply')
  await t.sendBack('MP-12')
  await t.sendBack('MP-13')
  await t.note('MP-14', 'Secret note')
  await t.approve('MP-14')
  assert.deepEqual(await see(t, 'MP-11'), ['queued', 'in a few seconds'])
  // Undone in time, or its note deleted.
  await t.save((task) => { task('MP-13').state = 'review'; task('MP-13').notes.pop() })
  await until(() => mails(t).length)
  await sleep(400)
  assert.equal(mails(t).length, 1)
  const [m] = mails(t)
  assert.match(m.body, /\nApproved: MP-14\nReplied to a question on: MP-11\nSent back from Review: MP-12\nWrote a note on: MP-14\n/)
  assert.ok(!/secret|MP-13/i.test(m.body), m.body)
  t.edit((b, task) => { task('MP-12').state = 'doing' })
  const got = await claim(t, m.claim)
  assert.deepEqual([got.ready, got.replied, got.sentBack, got.noted, got.skipped], [['MP-14'], ['MP-11'], [], ['MP-14'], [{ id: 'MP-12', why: 'taken or finished meanwhile (doing)' }]])
  // Not what an agent writes, nor a save that names a card where the person wrote nothing.
  t.edit((b, task) => { task('MP-11').notes.push({ at: new Date().toISOString(), by: 'claude', text: 'x' }) })
  await t.save((task) => { task('MP-14').desc = 'x' }, { wrote: ['MP-14', 'MP-11'] })
  await t.save((task) => { task('MP-13').notes.push({ at: new Date().toISOString(), by: 'human', text: 'an import' }) })
  await sleep(500)
  assert.equal(mails(t).length, 1)
  // Start agent… on a card sent back that the bot has: it may be about to go on with it.
  await t.sendBack('MP-13')
  await until(() => mails(t).length === 2)
  await claim(t, mails(t)[1].claim)
  await assert.rejects(t.start({ task: 'MP-13' }), /Marta already has MP-13/)
}, { cards: 4 })

on('the card shows who has it: sent, received, then the agent that the bot says it started, with a click to it', async (t) => {
  await t.who(BOT)
  await t.approve('MP-11', 'MP-12')
  await until(() => mails(t).length)
  await shows(t, 'MP-11', 'sent')
  const { claim: id, body } = mails(t)[0]
  assert.ok(body.includes(`link ID --workspace WORKSPACE --board ${t.file}`))
  t.edit((b, task) => { task('MP-12').desc = 'x' })
  await claim(t, id)
  assert.deepEqual([await see(t, 'MP-11'), await see(t, 'MP-12')], [['received', 'has this card'], undefined], 'the bot left the one that changed')
  // The bot starts its own agent, with Orca, and says so.
  const { workspaceId } = await t.orca.made({ projectId: 'p-site', name: 'bots-own', agent: 'codex' }, true), w = t.orca.workspaces.at(-1)
  assert.deepEqual(await run(t, 'link', 'mp-11', '--workspace', 'bots-own', '--board', t.file), { code: 0, ok: true, id: 'MP-11', workspace: w.path })
  let c = (await t.ask('agent.state'))['MP-11']
  assert.deepEqual([c.state, c.agent, c.name, c.linked, c.live], ['working', 'codex', 'bots-own', true, false])
  t.orca.agents[workspaceId][0].state = 'waiting'
  assert.equal((await t.ask('agent.state'))['MP-11'].state, 'waiting')
  await t.ask('agent.open', { task: 'MP-11', linked: true })
  const { host } = t.orca.worker
  assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: t.orca.agents[workspaceId][0].terminalId }])
  assert.deepEqual([host.callsOf('workspace.create'), host.callsOf('agent.launch'), t.orca.told], [[], [], []], 'only to look')
  // Another reply for the bot, while that agent works and once it is done.
  t.asks('MP-11')
  await t.note('MP-11')
  assert.equal((await t.ask('agent.state'))['MP-11'].how, 'Marta is told what you wrote: in a few seconds')
  await until(() => mails(t).length === 2)
  await sleep(100)
  assert.equal((await t.ask('agent.state'))['MP-11'].how, 'Marta was told what you did here and has not taken it yet')
  t.orca.agents[workspaceId][0].state = 'done'
  assert.equal((await see(t, 'MP-11'))[0], 'sent')
  // Not a workspace of Orca, a card or a board: nothing is linked. Gone later, it is not shown.
  for (const [args, why] of [[['MP-12', '--workspace', 'nowhere', '--board', t.file], /did not find the workspace nowhere, so nothing is linked/], [['MP-99', '--workspace', 'bots-own', '--board', t.file], /no card MP-99/], [['MP-12', '--workspace', 'bots-own', '--board', path.join(t.app, 'kanvas.json')], /nobody works on/]]) {
    const out = await run(t, 'link', ...args)
    assert.deepEqual([out.code, out.ok], [2, false])
    assert.match(out.error, why)
  }
  assert.equal((await run(t, 'link', 'MP-12', '--board', t.file)).code, 1)
  t.orca.workspaces.splice(t.orca.workspaces.indexOf(w), 1)
  assert.equal((await t.ask('agent.state'))['MP-11'].linked, undefined)
  // Once an agent writes on the card, it says enough.
  t.edit((b, task) => { task('MP-11').notes.push({ at: new Date(Date.now() + 1000).toISOString(), by: 'codex', text: 'Plan' }) })
  assert.equal(await see(t, 'MP-11'), undefined)
}, { cards: 2 })

on('with an automation, the card says its bot has it', async (t) => {
  t.orca.botOfAutomation = 'b-2'
  writeFileSync(path.join(t.home, 'approvals.json'), JSON.stringify({ version: 1, delaySeconds: 6, boards: [{ board: t.file, automation: AUTOMATION }] }))
  await t.approve('MP-11')
  const reg = registry(t), id = '22222222-2222-4333-8444-555555555555'
  Object.assign(reg.approvals[0], { status: 'noticed', notice: id })
  reg.notices.push({ id, tasks: ['MP-11'], at: new Date().toISOString(), automation: AUTOMATION, status: 'sent', attempts: 1 })
  writeFileSync(t.registry, JSON.stringify(reg))
  await t.ask('agent.state')
  for (let i = 0; i < 100 && (await t.ask('agent.state'))['MP-11'].agent !== 'Otis'; i++) await sleep(20)
  assert.deepEqual([(await t.ask('agent.state'))['MP-11'].agent, await see(t, 'MP-11')], ['Otis', ['sent', 'was told about this card and has not taken it yet']])
  await run(t, 'claim', id, '--board', t.file)
  assert.equal((await see(t, 'MP-11'))[0], 'received')
}, { cards: 1 })

on('a board in approvals.json: its approvals stay with the automation, and a bot can hear of the rest', async (t) => {
  const config = path.join(t.home, 'approvals.json'), old = JSON.stringify({ version: 1, delaySeconds: 6, boards: [{ board: t.file, automation: AUTOMATION }] })
  writeFileSync(config, old)
  await t.note('MP-11')
  await sleep(300)
  assert.equal(t.orca.sends, 0, 'as before, until the person says so')
  await t.who(BOT)
  await t.note('MP-11')
  await t.approve('MP-12')
  await until(() => mails(t).length)
  await sleep(300)
  assert.match(mails(t)[0].body, /\nWrote a note on: MP-11\n\n/)
  const reg = registry(t)
  assert.deepEqual(reg.approvals.map((a) => [a.task, a.kind, a.by]), [['MP-11', 'note', 'bot'], ['MP-12', undefined, undefined]])
  // What an old prompt runs: only its own approvals, as they always were.
  assert.deepEqual(await claim(t, null, 'pending', '--board', t.file), { code: 0 }, 'an empty list: the message is not in it')
  const notice = '22222222-2222-4333-8444-555555555555'
  Object.assign(reg.approvals[1], { status: 'noticed', notice })
  reg.notices.push({ id: notice, tasks: ['MP-12'], at: '2026-01-01T00:00:00Z', automation: AUTOMATION, status: 'sent', attempts: 1 })
  writeFileSync(t.registry, JSON.stringify(reg))
  assert.deepEqual(await claim(t, null, 'pending', '--board', t.file), { code: 0, 0: notice })
  assert.deepEqual(Object.keys(await claim(t, notice)), ['code', 'ok', 'notice', 'board', 'approvedAt', 'ready', 'skipped', 'scope'])
  assert.equal(readFileSync(config, 'utf8'), old)
  assert.deepEqual((await t.ask('agent.state')).auto, { who: 'bot', chosen: true, paused: false, automation: 'the automation', bot: 'Marta', hold: null })
}, { cards: 2 })

on('a board that an automation gets while it is open: the page hears it, its bot has a name, and nobody hears the rest', async (t) => {
  await t.who({ who: 'agent', project: 'p-app', agent: 'claude' })
  const posts = () => t.orca.worker.posts.filter((p) => p.event === 'agents').length, n = posts()
  t.orca.botOfAutomation = 'b-2'
  writeFileSync(path.join(t.home, 'approvals.json'), JSON.stringify({ version: 1, boards: [{ board: t.file, automation: AUTOMATION }] }))
  await until(() => posts() > n, 'the config is looked at every few seconds')
  let auto
  for (let i = 0; i < 100 && auto?.automation !== 'Otis'; i++) { await sleep(50); ({ auto } = await t.ask('agent.state')) }
  assert.deepEqual(auto, { who: 'nobody', chosen: false, paused: false, automation: 'Otis', bot: null, hold: null }, 'the person did not choose that')
})

on('the panel on a board with an automation: whose it is, and who hears the rest', async (t) => {
  writeFileSync(path.join(t.home, 'approvals.json'), JSON.stringify({ version: 1, boards: [{ board: t.file, automation: AUTOMATION }] }))
  t.orca.botOfAutomation = 'b-2'
  const p = await panelOf(t), settings = () => t.orca.worker.request('auto.boards', {}, { panel: 'boards' }).then(([b]) => b.settings)
  await p.see(() => p.text().includes('Otis already hears what you approve on this board'))
  assert.doesNotMatch(p.text(), /approvals\.json (gives|names)/)
  const radio = { type: 'RadioGroup' }
  assert.deepEqual([p.find(radio).props.value, p.find(radio).props.options.map((o) => o.label)], ['nobody', ['Nobody', 'Otis']])
  await p.select(radio, 'bot')
  await p.see(() => p.find({ type: 'Select', label: 'Bot' }))
  assert.deepEqual([(await settings()).who, (await settings()).bot.name], ['bot', 'Otis'])
  await p.select(radio, 'nobody')
  assert.equal((await settings()).who, 'nobody')
  // An automation with no bot: the person chooses one.
  t.orca.botOfAutomation = null
  await p.press({ label: 'Refresh' })
  await p.see(() => p.text().includes('An Orca automation already hears'))
  await p.select(radio, 'bot')
  await p.see(() => p.find({ type: 'Select', label: 'Bot' }))
  await p.select({ type: 'Select', label: 'Bot' }, 'b-1')
  assert.equal((await settings()).bot.name, 'Marta')
  assert.deepEqual([p.errors, p.warnings, p.refusals], [[], [], []])
})

on('a board that gets an automation later keeps its automation, and a prompt from before never gets a message for a bot', async (t) => {
  await t.who(BOT)
  await t.approve('MP-11')
  await until(() => mails(t).length)
  writeFileSync(path.join(t.home, 'approvals.json'), JSON.stringify({ version: 1, delaySeconds: 6, boards: [{ board: t.file, automation: AUTOMATION }] }))
  assert.deepEqual(await claim(t, null, 'pending', '--board', t.file), { code: 0 }, 'an empty list')
  await t.approve('MP-12')
  assert.equal(registry(t).approvals[1].by, undefined)
  await sleep(400)
  assert.equal(mails(t).length, 1)
  assert.equal((await claim(t, mails(t)[0].claim)).code, 0, 'what the bot was sent is still its own')
}, { cards: 2 })

/** The Kanvas panel on this worker. */
async function panelOf(t) {
  const names = ['boards.list', 'board.destinations', 'approvals.status', 'auto.boards', 'auto.choices', 'auto.bots', 'auto.set']
  const p = await mount(panel, { host: mockHost({ requests: Object.fromEntries(names.map((n) => [n, (input) => t.orca.worker.request(n, input, { panel: 'boards' })])) }) })
  await p.settled()
  const text = () => JSON.stringify(p.tree())
  return Object.assign(p, { text, see: async (what) => { for (let i = 0; i < 300 && !what(); i++) { await sleep(10); await p.settled() } assert.ok(what(), text()) } })
}

on('the Kanvas panel: a bot from a list, its chat, Pause; one with a new name; one that is gone', async (t) => {
  const p = await panelOf(t), { text, see } = p, radio = { type: 'RadioGroup' }, bot = { type: 'Select', label: 'Bot' }, options = (label) => p.find({ type: 'Select', label })?.props.options.map((o) => o.label)
  const settings = () => t.orca.worker.request('auto.boards', {}, { panel: 'boards' }).then(([b]) => b.settings)
  t.orca.bots[1].paused = true
  await p.select(radio, 'bot')
  await see(() => options('Bot'))
  assert.deepEqual([options('Bot'), (await settings()).who], [['Marta', 'Otis (paused)'], 'nobody'], 'nothing changes until one is chosen')
  await p.select(bot, 'b-1')
  await see(() => options('Chat'))
  assert.deepEqual(options('Chat'), ['A new one for this board', 'Garden'])
  const { who, bot: b, chat } = await settings()
  assert.deepEqual([who, b, chat], ['bot', { id: 'b-1', name: 'Marta' }, null])
  await p.select({ type: 'Select', label: 'Chat' }, 'c-old')
  assert.equal((await settings()).chat, 'c-old')
  await t.approve('MP-11')
  await p.post('agents', {})
  await p.settled()
  assert.match(text(), /MP-11 · Queued.*Marta: in a few seconds/s)
  await p.press({ text: 'Pause' })
  await p.settled()
  assert.match(text(), /Nothing is sent now: this board is paused/)
  t.orca.bots[0].name = 'Martina'
  await p.press({ label: 'Refresh' })
  await see(() => options('Bot')?.[0] === 'Martina')
  assert.equal((await settings()).bot.name, 'Martina')
  t.orca.bots.shift()
  await p.press({ label: 'Refresh' })
  await see(() => options('Bot')?.at(-1) === 'Martina (no longer in Orca)')
  for (const [bad, why] of [[{ bot: { id: '--x y', name: 'x' } }, /Choose a bot/], [{ bot: null }, /Choose a bot/], [{ bot: { id: 'b', name: 'n', cmd: 1 } }, /Choose a bot/], [{ chat: '$(x)' }, /Choose a chat/]]) await assert.rejects(t.who(bad), why)
  assert.deepEqual([p.errors, p.warnings, p.refusals], [[], [], []])
}, { cards: 1 })
