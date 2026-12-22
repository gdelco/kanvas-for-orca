// `orca plugin test .`: a bot that hears of a board (bots.mjs), through the real worker, on copies of the sample board and
// a stand-in Orca with its mail for bots (orca.mjs). Each bot is a fake: it claims with the receiver, as the message says.
import { assert, mockHost, mount } from 'orca/testing'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { AUTOMATION, cardsOn as on, registry, sleep, until } from './orca.mjs'
import { receiverFile, registryOf } from '../approvals.mjs'
import * as panel from '../panel.tsx'

const BOT = { id: 'b-1', name: 'Marta' }, OTIS = { id: 'b-2', name: 'Otis' }
const mails = (t) => t.orca.mail
const see = async (t, id) => { const { [id]: c } = await t.ask('agent.state'); return c && [c.state, c.why] }
const shows = async (t, id, state) => { for (let i = 0; i < 200; i++) { if ((await see(t, id))?.[0] === state) return; await sleep(20) } assert.fail(`${id} is ${await see(t, id)}, not ${state}`) }
/** What the bot runs: the commands of the message, from another folder. */
const run = (t, ...args) => new Promise((resolve) => execFile(process.execPath, [receiverFile(), ...args], { cwd: t.app, env: { ...process.env } }, (err, out) => resolve({ code: err?.code ?? 0, ...JSON.parse(out) })))
const claim = (t, id, ...rest) => run(t, ...(rest.length ? rest : ['claim', id, '--board', t.file]))

on('nobody hears of a board until the person says so: approving only approves, and nothing is recorded', async (t) => {
  await t.approve('AP-03')
  await t.note('MP-02')
  await sleep(400)
  assert.deepEqual([t.creates(), t.orca.sends, existsSync(registryOf(t.file))], [[], 0, false])
  assert.deepEqual(await t.ask('agent.state'), { hears: { bot: null, automation: null, chosen: false } })
  // Said by the person, it is another thing: they are not told again at each note.
  await t.who(null)
  assert.deepEqual((await t.ask('agent.state')).hears, { bot: null, automation: null, chosen: true })
})

on('nothing in a board, a card or a repository makes a bot hear of it', async (t) => {
  t.edit((b, task) => { Object.assign(b, { bot: BOT, hears: { bot: BOT } }); Object.assign(task('AP-03'), { bot: BOT, desc: 'Bot: Marta' }) })
  writeFileSync(path.join(t.dir, 'approvals.json'), JSON.stringify({ version: 1, boards: [{ board: t.file, automation: AUTOMATION }] }))
  // Read, drawn and saved by an editor, also with a bot among what it saves.
  await t.ask('agent.state')
  await t.save((task) => { task('AP-03').state = 'todo' }, { approve: ['AP-03'], bot: BOT })
  await t.note('MP-02', 'bot: Marta')
  await sleep(400)
  assert.deepEqual([t.orca.sends, Object.keys(t.orca.storage).filter((k) => k.startsWith('bots/')), (await t.ask('agent.state')).hears.bot], [0, [], null])
  for (const bad of [{ id: '--x y', name: 'x' }, { id: 'b' }, 'b-1', {}]) await assert.rejects(t.who(bad), /Choose a bot/)
  await assert.rejects(t.orca.worker.request('bots.set', { board: '/etc', bot: BOT }, { panel: 'boards' }), /no longer one of the Kanvas boards/)
})

on('an editor changes who hears of its own board, and of no other', async (t) => {
  const other = path.join(t.dir, 'other')
  mkdirSync(other)
  writeFileSync(path.join(other, 'kanvas.json'), readFileSync(t.file))
  writeFileSync(path.join(other, 'kanvas.kanvas'), 'another launcher')
  t.orca.workspaces.push({ id: 'folder:other', kind: 'folder', name: 'other', path: other, branch: null, hostId: 'local' })
  const all = async () => Object.fromEntries((await t.orca.worker.request('bots.boards', {}, { panel: 'boards' })).map((b) => [b.board, b.bot?.name ?? null]))
  await t.ask('bots.set', { bot: BOT, board: 'folder:other' })
  assert.deepEqual(await all(), { 'folder:board': 'Marta', 'folder:other': null }, 'its own, whatever board it names')
  await assert.rejects(t.ask('bots.set', { bot: BOT, workspace: 'folder:other' }), /changed or is gone/, 'it does not have the launcher of that one')
  await assert.rejects(t.orca.worker.request('bots.set', { bot: BOT }, { panel: 'board' }), /Expected the workspace/)
  await t.ask('bots.set', { bot: null })
  assert.deepEqual(await all(), { 'folder:board': null, 'folder:other': null })
})

on('a bot: one message with what was approved, in one chat of this board, and nothing else of the board', async (t) => {
  t.edit((b, task) => { b.title = 'Secret title'; task('MP-11').title = 'Secret card'; task('MP-11').desc = 'Secret words' })
  await t.who(BOT)
  assert.deepEqual((await t.ask('agent.state')).hears, { bot: BOT, automation: null, chosen: true })
  assert.equal(existsSync(receiverFile()), false, 'nothing is written before there is something to say')
  await t.approve('MP-11')
  await t.approve('MP-12')
  assert.equal(await see(t, 'MP-11'), undefined)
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
  assert.deepEqual([mails(t)[1].chat, t.orca.chats.length], [m.chat, 1])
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
  await shows(t, 'MP-16', 'unsent')
  assert.deepEqual([(await see(t, 'MP-16'))[1], await see(t, 'MP-15')], ['was not told: title or description changed since the approval: approve it again', undefined])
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
  assert.equal((await see(t, 'MP-11'))[1], 'was not told: Marta is paused in Orca. It is tried every minute')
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
  assert.match((await see(t, 'MP-11'))[1], /Marta is no longer one of your bots in Orca; choose another one/)
  await t.who(OTIS)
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

on('the chat was closed: a new one of this board, at once', async (t) => {
  await t.who(BOT)
  await t.approve('MP-11')
  await until(() => mails(t).length)
  t.orca.chats[0].closed = true
  await t.approve('MP-12')
  await until(() => mails(t).length === 2)
  await t.approve('MP-13')
  await until(() => mails(t).length === 3)
  const [a, b, c] = mails(t).map((m) => m.chat)
  assert.ok(a !== b && b === c, 'the next ones go to the new one')
}, { cards: 3 })

/** Two bots with chats, Marta's last used first: c-now, her Home Chat, c-long; c-shut is closed. */
const withChats = (t) => { t.orca.chats = [{ id: 'c-long', bot: 'b-1', title: 'A long one', at: 1 }, { id: 'c-home', bot: 'b-1', home: true, at: 5 }, { id: 'c-now', bot: 'b-1', title: 'Releases', at: 9 }, { id: 'c-shut', bot: 'b-1', title: 'Old', closed: true, at: 7 }, { id: 'c-otis', bot: 'b-2', title: 'Hers no', at: 8 }] }
/** Approves, and waits until the worker has Orca's answer. */
const told = async (t, ...ids) => { const n = mails(t).length; await t.approve(...ids); await until(() => mails(t).length > n && registry(t).messages.at(-1).status === 'sent'); return mails(t).at(-1).chat }

on('the person chooses the chat: its open ones by title, the last used first; what is said there never leaves Orca', async (t) => {
  withChats(t)
  assert.deepEqual(await t.ask('bots.chats'), { chats: [], chat: null, closed: false }, 'nobody hears')
  await t.who(BOT)
  assert.deepEqual(await t.ask('bots.chats'), { chats: [{ id: 'c-now', title: 'Releases' }, { id: 'home', title: 'Home' }, { id: 'c-long', title: 'A long one' }], chat: null, closed: false })
  await t.ask('bots.set', { bot: BOT, chat: 'c-long' })
  assert.deepEqual([await told(t, 'MP-11'), (await t.ask('bots.chats')).chat], ['c-long', 'c-long'])
  await t.who(BOT) // chosen again without one: it goes on there
  assert.equal(await told(t, 'MP-12'), 'c-long')
  // A new one, with the next message; from then on it is the one in use, by its title.
  await t.ask('bots.set', { bot: BOT, chat: null })
  const made = await told(t, 'MP-13'), now = await t.ask('bots.chats')
  assert.deepEqual([['c-long', 'c-now', 'c-home'].includes(made), now.chat, now.chats.find((c) => c.id === made).title], [false, made, `Kanvas: ${path.basename(t.dir)}`])
  assert.equal(await told(t, 'MP-14'), made)
  // Only one of that bot's, and open; and an editor, only for its own board.
  for (const chat of ['c-shut', 'c-otis', 'c-none', '--x', '$(x)', 7, {}]) await assert.rejects(t.ask('bots.set', { bot: BOT, chat }), /Marta has no such chat open/, String(chat))
  await assert.rejects(t.ask('bots.set', { bot: OTIS, chat: 'c-long' }), /Otis has no such chat open/)
  assert.deepEqual([(await t.ask('agent.state')).hears.bot, (await t.ask('bots.chats')).chat], [BOT, made])
  await assert.rejects(t.ask('bots.chats', { workspace: 'folder:other' }), /no longer open/)
  // Another bot starts in a chat of its own.
  await t.who(OTIS)
  assert.deepEqual(await t.ask('bots.chats'), { chats: [{ id: 'c-otis', title: 'Hers no' }, { id: 'home', title: 'Home' }], chat: null, closed: false })
}, { cards: 4 })

on("the bot's Home Chat: also after Orca puts another in its place", async (t) => {
  withChats(t)
  await t.who(BOT, 'home')
  assert.equal(await told(t, 'MP-11'), 'c-home')
  assert.equal((await t.ask('bots.chats')).chat, 'home')
  t.orca.chats.find((c) => c.id === 'c-home').closed = true
  t.orca.chats.push({ id: 'c-home-2', bot: 'b-1', home: true, at: 20 })
  assert.deepEqual(await t.ask('bots.chats'), { chats: [{ id: 'home', title: 'Home' }, { id: 'c-now', title: 'Releases' }, { id: 'c-long', title: 'A long one' }], chat: 'home', closed: false })
  assert.equal(await told(t, 'MP-12'), 'c-home-2')
}, { cards: 2 })

on('another chat: what waits to be sent goes there, and nothing that was sent', async (t) => {
  withChats(t)
  await t.who(BOT, 'c-now')
  await told(t, 'MP-11')
  t.orca.bots[0].paused = true
  await t.approve('MP-12')
  await shows(t, 'MP-12', 'unsent')
  // One that may have arrived, too: its answer was lost.
  await t.who(BOT, 'c-long')
  t.orca.bots[0].paused = false
  await t.who(BOT, 'home')
  await until(() => mails(t).length === 2)
  await sleep(400)
  assert.deepEqual(mails(t).map((m) => [m.chat, /Approved: (.*)/.exec(m.body)[1]]), [['c-now', 'MP-11'], ['c-home', 'MP-12']])
  assert.deepEqual((await claim(t, mails(t)[0].claim)).ready, ['MP-11'], 'what was sent stays as it was')
  // Lost on the way to one chat, sent to another: only the second message counts.
  t.orca.lose = 1
  await t.approve('MP-13')
  await until(() => mails(t).length === 3)
  await sleep(300)
  await t.who(BOT, 'c-long')
  await until(() => mails(t).length === 4)
  assert.deepEqual([mails(t)[3].chat, (await claim(t, mails(t)[2].claim)).code, (await claim(t, mails(t)[3].claim)).ready], ['c-long', 2, ['MP-13']])
  // A card edited after its approval still says so.
  t.orca.bots[0].paused = true
  await t.approve('MP-14')
  await shows(t, 'MP-14', 'unsent')
  t.edit((b, task) => { task('MP-14').title = 'Another thing' })
  t.orca.bots[0].paused = false
  await t.who(BOT, 'c-now')
  await until(() => registry(t).approvals.find((a) => a.task === 'MP-14').status === 'failed')
  await t.who(BOT, 'c-long')
  assert.match((await see(t, 'MP-14')).join(), /unsent,was not told: .*approve it again/)
}, { cards: 4 })

on('the chosen chat was closed: the list says so, and the next message starts one of this board', async (t) => {
  withChats(t)
  await t.who(BOT, 'c-now')
  t.orca.chats.find((c) => c.id === 'c-now').closed = true
  const { chats, ...now } = await t.ask('bots.chats')
  assert.deepEqual([now, chats.map((c) => c.id)], [{ chat: null, closed: true }, ['home', 'c-long']])
  const made = await told(t, 'MP-11')
  assert.equal(['c-now', 'c-home', 'c-long'].includes(made), false)
  assert.deepEqual([(await t.ask('bots.chats')).chat, (await t.ask('bots.chats')).closed], [made, false])
  // After a /clear Orca lists it under another id: it is not closed.
  t.orca.chats.find((c) => c.id === made).id = 'c-cleared'
  const after = await t.ask('bots.chats')
  assert.deepEqual([after.chat, after.closed, after.chats[0]], [made, false, { id: made, title: 'The chat of this board' }])
}, { cards: 1 })

on('changing who hears of the board with things waiting: nothing is done twice', async (t) => {
  await t.who(BOT)
  await t.approve('MP-11')
  await until(() => mails(t).length)
  await t.approve('MP-12')
  await t.who(null)
  await t.who(BOT)
  await sleep(500)
  assert.deepEqual([mails(t).length, registry(t).approvals[1].reason], [1, 'the bot of the board changed'], 'with nobody, what waits ends there')
  // MP-11 is still the bot's; started here first, the claim leaves it.
  await t.start({ task: 'MP-11' })
  assert.equal((await claim(t, mails(t)[0].claim)).code, 2, 'nothing to do')
  // The bot has it: Start agent… says so.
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
}, { cards: 4 })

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
  assert.deepEqual([host.callsOf('workspace.create'), t.orca.cliCalls], [[], []], 'only to look')
  // Another reply for the bot, while that agent works and once it is done.
  t.asks('MP-11')
  await t.note('MP-11')
  await until(() => mails(t).length === 2)
  await sleep(100)
  assert.equal((await see(t, 'MP-11'))[0], 'waiting')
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
  assert.deepEqual((await t.ask('agent.state')).hears, { bot: BOT, automation: 'the automation', chosen: true })
}, { cards: 2 })

on('a board that an automation gets while it is open: the page hears it, its bot has a name, and nobody hears the rest', async (t) => {
  const posts = () => t.orca.worker.posts.filter((p) => p.event === 'agents').length, n = posts()
  t.orca.botOfAutomation = 'b-2'
  writeFileSync(path.join(t.home, 'approvals.json'), JSON.stringify({ version: 1, boards: [{ board: t.file, automation: AUTOMATION }] }))
  await until(() => posts() > n, 'the config is looked at every few seconds')
  let hears
  for (let i = 0; i < 100 && hears?.automation !== 'Otis'; i++) { await sleep(50); ({ hears } = await t.ask('agent.state')) }
  assert.deepEqual(hears, { bot: null, automation: 'Otis', chosen: false })
  // A file that is not valid: no automation is on, and what the person chose goes on.
  await t.who(BOT)
  writeFileSync(path.join(t.home, 'approvals.json'), '{ nope')
  await t.approve('MP-11')
  await until(() => mails(t).length)
}, { cards: 1 })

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

on('the Kanvas panel: who hears of a board, from a list; what an automation hears; a bot that is gone', async (t) => {
  const names = ['boards.list', 'board.destinations', 'approvals.status', 'bots.boards', 'bots.list', 'bots.chats', 'bots.set']
  withChats(t)
  const p = await mount(panel, { host: mockHost({ requests: Object.fromEntries(names.map((n) => [n, (input) => t.orca.worker.request(n, input, { panel: 'boards' })])) }) })
  const text = () => JSON.stringify(p.tree()), see = async (what) => { for (let i = 0; i < 300 && !what(); i++) { await sleep(10); await p.settled() } assert.ok(what(), text()) }
  const list = (label) => p.find({ type: 'Select', label }), options = (label) => list(label)?.props.options.map((o) => o.label), hears = async () => (await t.ask('agent.state')).hears.bot
  t.orca.bots[1].paused = true
  await p.press({ label: 'Refresh' })
  await see(() => options('Who hears it')?.length === 3)
  assert.deepEqual([options('Who hears it'), list('Who hears it').props.value], [['Nobody', 'Marta', 'Otis (paused)'], '-'])
  await p.select({ type: 'Select', label: 'Who hears it' }, 'b-1')
  await see(() => list('Who hears it').props.value === 'b-1')
  assert.deepEqual(await hears(), BOT)
  // Its chat, only where there is a bot.
  await see(() => options('Chat'))
  assert.deepEqual([options('Chat'), list('Chat').props.value], [['A new chat for this board', 'Home', 'Releases', 'A long one'], '-'])
  await p.select({ type: 'Select', label: 'Chat' }, 'home')
  await see(() => list('Chat')?.props.value === 'home')
  await p.select({ type: 'Select', label: 'Chat' }, 'c-now')
  await see(() => list('Chat')?.props.value === 'c-now')
  t.orca.chats.find((c) => c.id === 'c-now').closed = true
  await p.press({ label: 'Refresh' })
  await see(() => text().includes('The chat it had was closed. The next message starts a new one.') && list('Chat').props.value === '-')
  t.orca.bots.shift()
  await p.press({ label: 'Refresh' })
  await see(() => options('Who hears it').join() === 'Nobody,Marta,Otis (paused)')
  await p.select({ type: 'Select', label: 'Who hears it' }, '-')
  assert.deepEqual([await hears(), !!list('Chat')], [null, false])
  t.orca.botOfAutomation = 'b-2'
  writeFileSync(path.join(t.home, 'approvals.json'), JSON.stringify({ version: 1, boards: [{ board: t.file, automation: AUTOMATION }] }))
  await p.press({ label: 'Refresh' })
  await see(() => text().includes('The automation hears what you approve on this board'))
  await t.ask('agent.state')
  await sleep(300)
  await p.post('agents', {})
  await see(() => text().includes('Otis hears what you approve on this board, through an Orca automation') && options('Who hears the rest'))
  await p.select({ type: 'Select', label: 'Who hears the rest' }, 'b-2')
  assert.deepEqual(await hears(), OTIS)
  await see(() => options('Chat for the rest')?.length === 3)
  assert.ok(text().includes('The automation stays as it is, with its own chat.'))
  assert.deepEqual([p.errors, p.warnings, p.refusals], [[], [], []])
})
