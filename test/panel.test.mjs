// `orca plugin test .`: the sidebar panel against the real worker, on a fresh project with no board and no
// launcher yet (a first run), in a temporary folder.
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as main from '../worker.mjs'
import { limited } from './limits.mjs'
import * as panel from '../panel.tsx'

process.env.KANVAS_FOR_ORCA_HOME = mkdtempSync(path.join(tmpdir(), 'kanvas-approvals-home-'))

test('first run: no board anywhere, the panel makes the first one and lists it; approvals are off', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-first-'))
  try {
    const worker = limited(await mountWorker(main, { host: mockHost({ results: {
      'workspace.list': { workspaces: [{ id: 'ws1', kind: 'folder', name: 'garden', path: dir, branch: null, hostId: 'local' }], truncated: false },
      'workspace.readContext': { workspaceId: 'ws1', branch: '', displayName: 'garden', terminals: [] },
      'workspace.open': { opened: true },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
    } }) }))
    const via = (name) => (input) => worker.request(name, input, { panel: 'boards' })
    const names = ['boards.list', 'board.destinations', 'approvals.status', 'bots.boards', 'bots.list', 'board.open', 'board.create']
    const p = await mount(panel, { host: mockHost({ requests: Object.fromEntries(names.map((n) => [n, via(n)])) }) })
    await p.settled()
    const drawn = () => JSON.stringify(p.tree())
    assert.ok(p.summary().includes('EmptyState "No Kanvas board yet"'), p.summary().join('\n'))
    assert.match(drawn(), /"Badge".*?"off"/, 'approvals off by default')
    assert.equal(existsSync(path.join(dir, 'kanvas.json')), false)

    await p.type({ label: 'Board name' }, 'Garden plan')
    await p.press({ text: 'Create board' })
    await p.settled()
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'kanvas.json'), 'utf8')).title, 'Garden plan')
    assert.ok(existsSync(path.join(dir, 'kanvas.kanvas')))
    assert.match(drawn(), /"ListItem".*?"title":"Garden plan"/, 'the new board is listed')
    assert.ok(!p.summary().some((x) => x.startsWith('EmptyState')))
    assert.match(drawn(), /already has a board/, 'no folder left without a board')
    assert.deepEqual(worker.host.callsOf('editor.open').length, 1, 'the new board opens in a tab')
    assert.deepEqual(p.errors, [])
    assert.deepEqual(p.warnings, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A panel over answers that the test changes: a board heard by a bot with 31 chats, Home among them.
async function heardPanel(over = {}) {
  const now = {
    chat: 'c-20', hold: null, asked: 0, set: [], dests: [], boards: 1,
    chats: [{ id: 'c-1', title: 'Señales y Refugios' }, { id: 'home', title: 'Home' }, ...Array.from({ length: 29 }, (_, i) => ({ id: `c-${i + 2}`, title: `Field notes of the trail crew, week ${30 - i}` }))],
    bots: [{ id: 'b-1', name: 'Marta' }, { id: 'b-2', name: 'Otis' }], ...over,
  }
  const board = (i) => ({ board: `ws${i}:board`, title: `Board ${i}`, detail: 'garden', bot: { id: 'b-1', name: 'Marta' }, chat: now.chat, automation: null })
  const p = await mount(panel, { host: mockHost({ requests: {
    'boards.list': () => ({ boards: [{ name: 'garden', title: 'Garden', detail: 'garden' }] }),
    'board.destinations': () => now.dests,
    'approvals.status': () => ({ state: 'off', config: 'approvals.json', error: null, boards: [], receiver: 'r.mjs' }),
    'bots.boards': () => Array.from({ length: now.boards }, (_, i) => board(i + 1)),
    'bots.list': () => now.bots,
    'bots.chats': async () => { now.asked++; const { chats, chat } = now; await now.hold; return { chats, chat, closed: false } },
    'bots.set': (x) => { now.set.push(x); if (x.chat !== undefined) now.chat = x.chat; return {} },
  } }) })
  await p.settled()
  const titles = (e) => p.findAll({ type: 'ListItem' }).filter((x) => x.path.startsWith(e.path)).map((x) => (x.props.current ? '* ' : '') + x.text)
  return Object.assign(p, {
    now,
    pick: (label) => p.find({ type: 'Collapsible', label }) ?? p.findAll({ type: 'Collapsible' }).find((x) => x.props.title === label),
    found: () => titles(p.find({ type: 'Box' })),
    fixed: () => { const box = p.find({ type: 'Box' }), its = p.findAll({ type: 'Collapsible' }).find((x) => box.path.startsWith(x.path)); return titles(its).slice(titles(box).length) },
    clean: () => assert.deepEqual([p.errors, p.warnings, p.refusals], [[], [], []]),
  })
}
const SEARCH = { type: 'Input', label: 'Search chats' }

test('the chat of a bot with 31: closed it says the one in use; opened, it is searched by title, and choosing closes it', async () => {
  const p = await heardPanel()
  assert.equal(p.find({ type: 'Select', label: 'Chat' }), null)
  assert.deepEqual([p.pick('Chat').props.description, p.pick('Chat').props.open, p.find(SEARCH)], ['Field notes of the trail crew, week 12', false, null])
  await p.toggle(p.pick('Chat'))
  assert.deepEqual([p.found().length, p.found().filter((x) => x.startsWith('*')), p.fixed()], [30, ['* Field notes of the trail crew, week 12'], ['A new chat for this board', 'Home']])
  const { scroll, height } = p.find({ type: 'Box' }).props
  assert.deepEqual([scroll, height > 200], ['y', true], 'a place of its own that scrolls, of one height')
  for (const [text, found] of [['SENALES y', ['Señales y Refugios']], ['week 3', ['Field notes of the trail crew, week 30', 'Field notes of the trail crew, week 3']], ['home', []]]) {
    await p.type(SEARCH, text, { replace: true })
    assert.deepEqual([p.found(), p.fixed()], [found, ['A new chat for this board', 'Home']], text)
    assert.equal(p.find({ type: 'Box' }).text.includes('No chats match'), !found.length, text)
  }
  await p.submit(SEARCH)
  assert.deepEqual([p.now.set, !!p.find(SEARCH)], [[], true], 'Enter with nothing found chooses nothing')
  await p.type(SEARCH, 'señales', { replace: true })
  await p.press({ type: 'ListItem', text: 'Señales y Refugios' })
  assert.deepEqual([p.now.set.at(-1).chat, p.pick('Chat').props.open, p.pick('Chat').props.description], ['c-1', false, 'Señales y Refugios'])
  // The two that are always there, and Enter for the first one found. Opened again, nothing is searched.
  for (const [choose, chat, says] of [
    [() => p.press({ type: 'ListItem', text: 'Home' }), 'home', 'Home'],
    [() => p.press({ type: 'ListItem', text: 'A new chat for this board' }), null, 'A new chat for this board'],
    [() => p.type(SEARCH, 'WEEK 7', { submit: true }), 'c-25', 'Field notes of the trail crew, week 7'],
  ]) {
    await p.toggle(p.pick('Chat'))
    assert.deepEqual([p.valueOf(SEARCH), p.found().length], ['', 30])
    await choose()
    assert.deepEqual([p.now.set.at(-1).chat, p.pick('Chat').props.open, p.pick('Chat').props.description], [chat, false, says])
  }
  p.clean()
})

test('the panel looks again while a chat is searched: the list stays open and in its place, with what is written', async () => {
  const p = await heardPanel({ chat: null })
  await p.toggle(p.pick('Chat'))
  await p.type(SEARCH, 'week 1')
  const all = () => { const box = p.find({ type: 'Box' }); return [p.pick('Chat').path, box.path, p.valueOf(SEARCH), p.found()] }, before = all()
  await p.post('agents', {})
  assert.deepEqual([all(), p.now.asked], [before, 1], 'nothing changed')
  // The next message started its new chat: the list is asked for again, and until it comes the one there stays.
  let come
  Object.assign(p.now, { chat: 'c-new', chats: [{ id: 'c-new', title: 'Trail signs, week 1' }, ...p.now.chats], hold: new Promise((r) => { come = r }) })
  const looks = p.post('agents', {})
  for (let i = 0; i < 100 && p.now.asked < 2; i++) await new Promise((r) => setTimeout(r, 5))
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual([all(), p.now.asked], [before, 2], 'while it is asked for')
  come()
  await looks
  await p.settled()
  assert.deepEqual([all().slice(0, 3), p.found()], [before.slice(0, 3), ['* Trail signs, week 1', ...before[3]]])
  assert.equal(p.pick('Chat').props.description, 'Trail signs, week 1')
  await p.press({ label: 'Refresh' })
  assert.deepEqual([p.now.asked, all().slice(0, 3)], [3, before.slice(0, 3)], 'nor with Refresh')
  p.clean()
})

test("short lists are Orca's own Select; folders, boards and bots are searched from nine", async () => {
  const p = await heardPanel({ chats: [{ id: 'c-20', title: 'Releases' }], boards: 2, dests: [{ workspace: 'w0', label: 'garden', path: '/tmp/garden', existing: null }] })
  assert.deepEqual([p.findAll({ type: 'Select' }).map((x) => [x.props.label, x.props.options.length]), p.findAll({ type: 'Collapsible' })], [[['Folder', 1], ['Board', 2], ['Who hears it', 3], ['Chat', 2]], []])
  Object.assign(p.now, { boards: 9, bots: Array.from({ length: 8 }, (_, i) => ({ id: `b-${i + 1}`, name: `Bot ${i + 1}` })), dests: Array.from({ length: 9 }, (_, i) => ({ workspace: `w${i}`, label: `garden ${i}`, path: `/tmp/garden-${i}`, existing: null })) })
  await p.press({ label: 'Refresh' })
  assert.deepEqual([p.findAll({ type: 'Collapsible' }).map((x) => x.props.title), p.findAll({ type: 'Select' }).map((x) => x.props.label)], [['Folder', 'Board', 'Who hears it'], ['Chat']])
  await p.toggle(p.pick('Folder'))
  await p.type({ type: 'Input', label: 'Search folders' }, 'garden-7', { submit: true })
  assert.equal(p.pick('Folder').props.description, 'garden 7 · /tmp/garden-7')
  // One is open at a time.
  await p.toggle(p.pick('Board'))
  await p.toggle(p.pick('Who hears it'))
  assert.deepEqual([p.findAll({ type: 'Box' }).length, p.fixed(), p.found().length], [1, ['Nobody'], 8])
  await p.press({ type: 'ListItem', text: 'Nobody' })
  assert.equal(p.now.set.at(-1).bot, null)
  p.clean()
})
