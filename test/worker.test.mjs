// `orca plugin test .`: the worker against copies of a fictional sample board (test/fixtures/trailhead.json) in
// temporary folders. With KANVAS_PY=<path to the Kanvas CLI's kanvas.py> it also checks lock and format
// compatibility with that CLI (docs/development.md says how to get it).
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as main from '../worker.mjs'
import { check } from '../build.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const SAMPLE = path.join(here, 'fixtures', 'trailhead.json')
// Agent approvals: a config home of its own, empty, so these tests never read or write the real one.
process.env.KANVAS_FOR_ORCA_HOME = mkdtempSync(path.join(tmpdir(), 'kanvas-approvals-home-'))
const KANVAS_PY = process.env.KANVAS_PY && existsSync(process.env.KANVAS_PY) ? process.env.KANVAS_PY : null
const noCli = !KANVAS_PY
const cli = (dir, ...args) => execFileSync('python3', ['-I', KANVAS_PY, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', KANVAS_STATE_DIR: path.join(dir, '.state') } })

// Every fixture board has this launcher unless a test gives it its own; editors send it with each request.
const L = 'fixture launcher'
function workspace() {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-'))
  writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(dir, 'kanvas.kanvas'), L)
  return dir
}
async function mounted(dir, extra = {}) {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [{ id: 'ws1', kind: 'folder', name: 'trailhead', path: dir, branch: null, hostId: 'local' }, ...(extra.more || [])], truncated: false },
      'workspace.readContext': { workspaceId: extra.focus ?? 'ws1', branch: '', displayName: 'trailhead', terminals: [] },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
    },
  })
  return mountWorker(main, { host })
}

test('the editor page is the pinned Kanvas 0.5.0 page with only the listed changes (offline check)', () => {
  assert.equal(check(), 'e9f8f5b8a6b137618aea5fd826c38bd1967b0e184ea027dc7e1eaf1d70efdcd1')
})

test('an editor finds its board by its launcher, wherever the focus is, and never another one', async () => {
  const a = workspace(), b = workspace(), c = workspace()
  writeFileSync(path.join(a, 'kanvas.kanvas'), 'launcher A')
  writeFileSync(path.join(b, 'kanvas.kanvas'), 'launcher B')
  writeFileSync(path.join(c, 'kanvas.kanvas'), 'launcher B')
  const ws = (id, dir, hostId = 'local') => ({ id, kind: 'folder', name: id, path: dir, branch: null, hostId })
  // Focus on another workspace (a cold start): A still opens A's board.
  let w = await mounted(a, { more: [ws('wsB', b), ws('wsC', c), ws('ssh', a, 'ssh:box')], focus: 'wsC' })
  assert.deepEqual(await w.request('board.locate', { launcher: 'launcher A' }), { workspace: 'ws1', name: 'trailhead', folder: path.basename(a), selector: false })
  // Two launchers with the same text: the focused one, if it is one of them; else refused, never a guess.
  assert.deepEqual(await w.request('board.locate', { launcher: 'launcher B' }), { workspace: 'wsC', name: 'wsC', folder: path.basename(c), selector: false })
  w = await mounted(a, { more: [ws('wsB', b), ws('wsC', c)], focus: 'ws1' })
  await assert.rejects(w.request('board.locate', { launcher: 'launcher B' }), /2 workspaces have this same/)
  await assert.rejects(w.request('board.locate', { launcher: 'launcher Z' }), /No workspace open in Orca has this/)
  await assert.rejects(w.request('board.locate', {}), /text of the launcher/)
  assert.deepEqual(w.refusals, [])
  assert.ok(w.logs.every((l) => !l.includes(tmpdir())), 'logs name workspaces by id, not by path')
  for (const d of [a, b, c]) rmSync(d, { recursive: true })
})

test('reads the board with the server ETag, and 304 when unchanged', async () => {
  const dir = workspace(), w = await mounted(dir)
  const r = await w.request('board.read', { workspace: 'ws1', launcher: L })
  assert.equal(r.status, 200)
  assert.equal(r.text, readFileSync(path.join(dir, 'kanvas.json'), 'utf8'))
  assert.match(r.etag, /^"[0-9a-f]{20}"$/)
  assert.equal((await w.request('board.read', { workspace: 'ws1', launcher: L, ifNoneMatch: r.etag })).status, 304)
  assert.deepEqual(w.refusals, [])
  rmSync(dir, { recursive: true })
})

test('writes on the version read; another write in between is a 409 with the new board', async () => {
  const dir = workspace(), w = await mounted(dir)
  const first = await w.request('board.read', { workspace: 'ws1', launcher: L })
  // Someone else (an agent) changes the board meanwhile.
  const theirs = JSON.parse(first.text)
  theirs.tasks.find((t) => t.id === 'MP-04').notes.push({ at: '2026-10-27T09:00:00Z', by: 'claude', text: 'agent was here' })
  writeFileSync(path.join(dir, 'kanvas.json'), JSON.stringify(theirs, null, 2) + '\n')
  const board = JSON.parse(first.text)
  board.title = 'Renamed by the human'
  const stale = await w.request('board.write', { workspace: 'ws1', launcher: L, ifMatch: first.etag, text: JSON.stringify(board, null, 2) + '\n' })
  assert.equal(stale.status, 409)
  assert.match(stale.text, /agent was here/)
  // Replayed on the newer version, as the page does, it lands, and nothing of the agent's is lost.
  const merged = JSON.parse(stale.text)
  merged.title = 'Renamed by the human'
  assert.equal((await w.request('board.write', { workspace: 'ws1', launcher: L, ifMatch: stale.etag, text: JSON.stringify(merged, null, 2) + '\n' })).status, 200)
  const now = JSON.parse(readFileSync(path.join(dir, 'kanvas.json'), 'utf8'))
  assert.equal(now.title, 'Renamed by the human')
  assert.match(JSON.stringify(now), /agent was here/)
  assert.deepEqual(readdirSync(dir).sort(), ['kanvas.json', 'kanvas.kanvas'], 'no lock or temporary file is left')
  rmSync(dir, { recursive: true })
})

test('the Kanvas CLI and the editor share the board: lock, format and check', { skip: noCli }, async () => {
  const dir = workspace(), w = await mounted(dir)
  const first = await w.request('board.read', { workspace: 'ws1', launcher: L })
  cli(dir, '--as', 'claude', 'note', 'MP-04', 'agent was here')
  const board = JSON.parse(first.text)
  board.title = 'Renamed by the human'
  const stale = await w.request('board.write', { workspace: 'ws1', launcher: L, ifMatch: first.etag, text: JSON.stringify(board, null, 2) + '\n' })
  assert.equal(stale.status, 409)
  const merged = JSON.parse(stale.text)
  merged.title = 'Renamed by the human'
  assert.equal((await w.request('board.write', { workspace: 'ws1', launcher: L, ifMatch: stale.etag, text: JSON.stringify(merged, null, 2) + '\n' })).status, 200)
  assert.match(cli(dir, 'show', 'MP-04'), /agent was here/)
  assert.match(cli(dir, 'check'), /^OK/)
  rmSync(dir, { recursive: true })
})

test('refuses boards the CLI could not use, and writes without If-Match', async () => {
  const dir = workspace(), w = await mounted(dir)
  const { etag, text } = await w.request('board.read', { workspace: 'ws1', launcher: L })
  const before = readFileSync(path.join(dir, 'kanvas.json'), 'utf8')
  const dup = JSON.parse(text)
  dup.tasks.push({ ...dup.tasks[0] })
  assert.equal((await w.request('board.write', { workspace: 'ws1', launcher: L, ifMatch: etag, text: JSON.stringify(dup) })).status, 400)
  assert.equal((await w.request('board.write', { workspace: 'ws1', launcher: L, ifMatch: etag, text: '{"kanvas":1}' })).status, 400)
  assert.equal((await w.request('board.write', { workspace: 'ws1', launcher: L, ifMatch: etag, text: 'nope' })).status, 400)
  assert.equal((await w.request('board.write', { workspace: 'ws1', launcher: L, ifMatch: null, text })).status, 428)
  assert.equal(readFileSync(path.join(dir, 'kanvas.json'), 'utf8'), before)
  rmSync(dir, { recursive: true })
})

test('waits for the CLI lock, and breaks one a crashed process left', async () => {
  const dir = workspace(), w = await mounted(dir)
  const { etag, text } = await w.request('board.read', { workspace: 'ws1', launcher: L })
  const lock = path.join(dir, 'kanvas.json.lock')
  writeFileSync(lock, '')
  const t0 = Date.now()
  const b = JSON.parse(text)
  b.title = 'after the lock'
  const r = await w.request('board.write', { workspace: 'ws1', launcher: L, ifMatch: etag, text: JSON.stringify(b, null, 2) + '\n' })
  assert.equal(r.status, 200)
  assert.ok(Date.now() - t0 >= 4000, 'a fresh lock is respected until it is stale')
  assert.ok(!existsSync(lock))
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), [])
  rmSync(dir, { recursive: true })
})

test('only kanvas.json of a known local workspace: no paths from the editor', async () => {
  const dir = workspace(), w = await mounted(dir, { more: [{ id: 'ssh', kind: 'worktree', name: 'remote', path: '/srv/x', branch: 'main', hostId: 'ssh:box' }] })
  await assert.rejects(w.request('board.read', { workspace: 'nope', launcher: L }), /no longer open/)
  await assert.rejects(w.request('board.read', { workspace: 'ssh', launcher: L }), /this computer only/)
  await assert.rejects(w.request('board.read', {}), /workspace of the board/)
  // A path in the input is not a field the worker reads.
  const r = await w.request('board.read', { workspace: 'ws1', launcher: L, path: '/etc/passwd', ref: '../../etc/passwd' })
  assert.equal(r.status, 200)
  assert.equal(await w.request('image.read', { workspace: 'ws1', launcher: L, ref: '../kanvas.json' }), null)
  assert.equal(await w.request('image.read', { workspace: 'ws1', launcher: L, ref: 'kanvas-files/../../x.png' }), null)
  rmSync(dir, { recursive: true })
})

test('a missing board says how to make one, and is not taken for a closed server board', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-')), w = await mounted(dir)
  writeFileSync(path.join(dir, 'kanvas.kanvas'), L)
  const r = await w.request('board.read', { workspace: 'ws1', launcher: L })
  assert.equal(r.status, 503)
  assert.match(r.error, /New board .* "kanvas init"/)
  rmSync(dir, { recursive: true })
})

test('attachments: stored by content hash as the CLI names them, read back in chunks, refused when not an image', async () => {
  const dir = workspace(), w = await mounted(dir)
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(main.CHUNK + 1000, 7)])
  const half = png.length >> 1
  assert.deepEqual(await w.request('image.write', { workspace: 'ws1', launcher: L, upload: 'u', data: png.subarray(0, half).toString('base64') }), { path: null })
  const { path: ref } = await w.request('image.write', { workspace: 'ws1', launcher: L, upload: 'u', data: png.subarray(half).toString('base64'), done: true })
  assert.match(ref, /^kanvas-files\/[0-9a-f]{16}\.png$/)
  const a = await w.request('image.read', { workspace: 'ws1', launcher: L, ref })
  const b = await w.request('image.read', { workspace: 'ws1', launcher: L, ref, offset: main.CHUNK })
  assert.equal(a.size, png.length)
  assert.ok(Buffer.concat([Buffer.from(a.data, 'base64'), Buffer.from(b.data, 'base64')]).equals(png))
  await assert.rejects(w.request('image.write', { workspace: 'ws1', launcher: L, upload: 'v', data: Buffer.from('<svg/>').toString('base64'), done: true }), /PNG, JPEG/)
  rmSync(dir, { recursive: true })
})

// "Open Kanvas" (palette and status bar item), the board selector and "New board".
const ws = (id, dir, hostId = 'local', more = {}) => ({ id, kind: 'folder', name: id, path: dir, branch: null, hostId, ...more })
const ctx = (id) => ({ workspaceId: id, branch: '', displayName: id, terminals: [] })
async function opener(list, context, results = {}) {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: list, truncated: false },
      'workspace.readContext': context,
      'workspace.open': { opened: true },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      ...results,
    },
  })
  return mountWorker(main, { host })
}
const shown = (w) => ({ workspace: w.host.callsOf('workspace.open'), editor: w.host.callsOf('editor.open') })
const opens = (...ids) => ({ workspace: ids.map((id) => ({ workspaceId: id })), editor: ids.map((id) => ({ workspaceId: id, path: 'kanvas.kanvas' })) })
const files = (dir) => readdirSync(dir).sort()
const launcherOf = (dir) => readFileSync(path.join(dir, 'kanvas.kanvas'), 'utf8')
// A board with its own launcher and title.
function boardDir(launcher, board = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-'))
  writeFileSync(path.join(dir, 'kanvas.json'), JSON.stringify({ kanvas: 1, title: path.basename(dir), groups: [], tasks: [], ...board }, null, 2) + '\n')
  writeFileSync(path.join(dir, 'kanvas.kanvas'), launcher)
  return dir
}

test('the command and the status bar item are global: the item is never disabled for lack of a workspace', () => {
  const m = JSON.parse(readFileSync(path.join(here, '..', 'orca-plugin.json'), 'utf8')).contributes
  assert.deepEqual(m.commands, [{ id: 'open', title: 'Open Kanvas' }])
  assert.equal(m.statusBarItems[0].command, 'open')
})

test('boards go by their title, else their folder', () => {
  assert.equal(main.humanName({ title: 'Trailhead' }, 'trailhead'), 'Trailhead')
  assert.equal(main.humanName({ title: '  ' }, 'folder'), 'folder')
  assert.equal(main.humanName({}, 'folder'), 'folder')
})

test('one board per project: the main checkout; launchers with the same text stay out', () => {
  const b = (id, extra) => ({ id, kind: 'worktree', projectId: 'p', path: `/w/${id}`, real: `/w/${id}`, launcher: id, label: id, detail: id, ...extra })
  const roots = new Map([['p', '/w/main'], ['q', '/q']])
  const pick = (found) => main.pickBoards(found, { roots }).map((x) => x.id)
  assert.deepEqual(pick([b('dev'), b('main')]), ['main'])
  assert.deepEqual(pick([b('a'), b('b')]), ['a', 'b'])
  assert.deepEqual(pick([b('f1', { kind: 'folder', launcher: 'copy' }), b('f2', { kind: 'folder', launcher: 'copy' }), b('f3', { kind: 'folder' })]), ['f3'])
})

test('the selector lists the valid local boards by name, homonyms told apart, and writes nothing while looking', async () => {
  const web = boardDir('web launcher', { title: 'Website relaunch' })
  const one = boardDir('one launcher', { title: 'Field notes' }), two = boardDir('two launcher', { title: 'Field notes' })
  const hid = boardDir('hidden launcher', { title: 'Hidden' })
  const broken = boardDir('broken launcher')
  writeFileSync(path.join(broken, 'kanvas.json'), '{ not json')
  const half = workspace()
  rmSync(path.join(half, 'kanvas.kanvas'))
  const copyA = boardDir('copied launcher'), copyB = boardDir('copied launcher')
  const escape = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-'))
  writeFileSync(path.join(escape, 'kanvas.json'), '{"tasks":[]}')
  symlinkSync(path.join(web, 'kanvas.kanvas'), path.join(escape, 'kanvas.kanvas')) // a launcher linking out of its workspace
  const dirs = [web, one, two, hid, broken, half, copyA, copyB, escape]
  const stamp = () => dirs.map((d) => files(d).map((f) => `${f}:${readFileSync(path.join(d, f)).length}`))
  const before = stamp()
  const list = [ws('web', web, 'local', { name: 'website' }), ws('one', one), ws('two', two), ws('hid', hid, 'local', { projectId: 'hiddenP' }), ws('broken', broken),
    ws('half', half), ws('copyA', copyA), ws('copyB', copyB), ws('escape', escape), ws('remote', one, 'ssh:box'), ws('relative', 'some/where')]
  const w = await opener(list, ctx('web'), { 'project.list': { projects: [{ id: 'hiddenP', name: 'hidden', kind: 'folder', hostId: 'local', path: hid, hidden: true }], truncated: false } })
  const { boards, manage } = await w.request('boards.list', { workspace: 'web', launcher: 'web launcher' })
  assert.equal(manage, false)
  assert.deepEqual(boards.map((b) => [b.name, b.title]), [['one', 'Field notes'], ['two', 'Field notes'], ['web', 'Website relaunch']])
  assert.notEqual(boards[0].detail, boards[1].detail)
  assert.match(boards[2].detail, /^website · /)
  // A tab of a board not offered (a hidden project's) still finds itself in the list, so it is not taken for closed.
  const mine = await w.request('boards.list', { workspace: 'hid', launcher: 'hidden launcher' })
  assert.deepEqual(mine.boards.map((b) => b.name), ['hid', 'one', 'two', 'web'])
  assert.deepEqual(stamp(), before)
  assert.deepEqual(shown(w), opens())
  assert.deepEqual(w.refusals, [])
  for (const d of dirs) rmSync(d, { recursive: true })
})

test('choosing a board opens it in its own tab, A to B to A, and only one offered right now', async () => {
  const a = boardDir('A launcher', { title: 'Alpha' }), b = boardDir('B launcher', { title: 'Beta' }), hidden = boardDir('H launcher')
  const w = await opener([ws('A', a), ws('B', b), ws('H', hidden, 'local', { projectId: 'h' })], ctx('A'), { 'project.list': { projects: [{ id: 'h', name: 'h', kind: 'folder', hostId: 'local', path: hidden, hidden: true }], truncated: false } })
  for (const target of ['B', 'A']) assert.deepEqual(await w.request('board.open', { target }), { opened: target })
  assert.deepEqual(shown(w), opens('B', 'A'))
  assert.deepEqual(w.posts, [])
  for (const target of ['H', 'nope', '../x', undefined]) await assert.rejects(w.request('board.open', { target }), /no longer one of the Kanvas boards/)
  rmSync(b, { recursive: true })
  await assert.rejects(w.request('board.open', { target: 'B' }), /no longer one/)
  assert.deepEqual(shown(w), opens('B', 'A'))
  for (const d of [a, hidden]) rmSync(d, { recursive: true })
})

test('two boards with the same task ids stay apart: each tab reads and writes only its own, and a changed launcher stops it', async () => {
  const a = workspace(), b = workspace()
  writeFileSync(path.join(a, 'kanvas.kanvas'), 'A launcher')
  writeFileSync(path.join(b, 'kanvas.kanvas'), 'B launcher')
  const w = await opener([ws('A', a), ws('B', b)], ctx('B'))
  const ra = await w.request('board.read', { workspace: 'A', launcher: 'A launcher' }), rb = await w.request('board.read', { workspace: 'B', launcher: 'B launcher' })
  assert.equal(ra.etag, rb.etag) // the same sample board in both, so the same ETag: the workspace keeps them apart
  const next = JSON.parse(ra.text)
  next.tasks.find((t) => t.id === 'MP-04').title = 'Only in A'
  assert.equal((await w.request('board.write', { workspace: 'A', launcher: 'A launcher', ifMatch: ra.etag, text: JSON.stringify(next, null, 2) + '\n' })).status, 200)
  assert.equal(JSON.parse(readFileSync(path.join(a, 'kanvas.json'), 'utf8')).tasks.find((t) => t.id === 'MP-04').title, 'Only in A')
  assert.notEqual(JSON.parse(readFileSync(path.join(b, 'kanvas.json'), 'utf8')).tasks.find((t) => t.id === 'MP-04').title, 'Only in A')
  // A tab that names B with A's launcher (or a launcher replaced meanwhile) gets nothing.
  await assert.rejects(w.request('board.read', { workspace: 'B', launcher: 'A launcher' }), /changed or is gone/)
  await assert.rejects(w.request('board.write', { workspace: 'B', launcher: 'A launcher', ifMatch: rb.etag, text: rb.text }), /changed or is gone/)
  await assert.rejects(w.request('board.read', { workspace: 'B' }), /text of the launcher/)
  writeFileSync(path.join(a, 'kanvas.kanvas'), 'A launcher, edited')
  await assert.rejects(w.request('board.read', { workspace: 'A', launcher: 'A launcher' }), /changed or is gone/)
  for (const d of [a, b]) rmSync(d, { recursive: true })
})

test('Open Kanvas opens the focused workspace board with its selector, in a new tab or the one already open', async () => {
  const dir = boardDir('focused launcher', { title: 'Focused' }), other = boardDir('other launcher', { title: 'Other' })
  const w = await opener([ws('other', other), ws('ws1', dir)], ctx('ws1'))
  assert.equal(await w.command('open'), 'Kanvas: Focused')
  assert.deepEqual(shown(w), opens('ws1'))
  assert.match(w.logs.at(-1), /^Open Kanvas: focused workspace, selector open$/)
  // A new tab finds the selector waiting, once; a tab already open hears the post.
  assert.deepEqual(w.posts, [{ event: 'selector', payload: { workspace: 'ws1' } }])
  assert.equal((await w.request('board.locate', { launcher: 'focused launcher' })).selector, true)
  assert.equal((await w.request('board.locate', { launcher: 'focused launcher' })).selector, false)
  await w.command('open')
  assert.deepEqual(w.posts.length, 2)
  assert.deepEqual(w.refusals, [])
  for (const d of [dir, other]) rmSync(d, { recursive: true })
})

test('Open Kanvas from a bot chat, a folder without board, a remote or no workspace: the last board chosen, else the first', async () => {
  const bare = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-')), first = boardDir('first launcher', { title: 'Alpha' }), other = boardDir('other launcher', { title: 'Other' })
  const list = [ws('bot', bare), ws('other', other), ws('remote', other, 'ssh:box'), ws('first', first)]
  const before = files(bare)
  for (const [context, focus] of [[ctx('bot'), 'bot'], [ctx('remote'), 'remote'], [null, 'none'], [() => { throw hostError('unavailable') }, 'none']]) {
    const w = await opener(list, context)
    assert.equal(await w.command('open'), 'Kanvas: Alpha', `focus ${focus}`)
    assert.deepEqual(shown(w), opens('first'))
    assert.match(w.logs.at(-1), /^Open Kanvas: first board, selector open$/)
    assert.deepEqual(w.host.callsOf('statusBar.update').at(-1), { id: 'open', tone: 'neutral', tooltip: 'Kanvas: choose a board or make one' })
    // Once another board is chosen, it is the one shown from places without a board.
    await w.request('board.open', { target: 'other' })
    assert.equal(await w.command('open'), 'Kanvas: Other')
    assert.deepEqual(shown(w), opens('first', 'other', 'other'))
    assert.match(w.logs.at(-1), /^Open Kanvas: last chosen/)
    assert.deepEqual(w.refusals, [])
  }
  assert.deepEqual(files(bare), before)
  for (const d of [bare, first, other]) rmSync(d, { recursive: true })
})

test('Open Kanvas with no board at all: says where to make the first one, opens and writes nothing', async () => {
  const bare = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-'))
  for (const [list, context] of [[[ws('bot', bare)], ctx('bot')], [[], null]]) {
    const w = await opener(list, context)
    assert.match(await w.command('open'), /^No Kanvas board yet\. Open the Kanvas panel .* New board/)
    assert.deepEqual(shown(w), opens())
    const item = w.host.callsOf('statusBar.update').at(-1)
    assert.equal(item.tone, 'accent')
    assert.match(item.tooltip, /New board/)
  }
  assert.deepEqual(readdirSync(bare), [])
  rmSync(bare, { recursive: true })
})

test('Open Kanvas reports a host refusal of editor.open, and the next success clears the warning', async () => {
  let refuse = true
  const dir = boardDir('x launcher', { title: 'X' })
  const w = await opener([ws('x', dir)], null, { 'editor.open': () => { if (refuse) throw hostError('action_failed', 'renderer_unavailable'); return { opened: true } } })
  await assert.rejects(w.command('open'), /renderer_unavailable/)
  assert.equal(w.host.callsOf('statusBar.update').at(-1).tone, 'warning')
  assert.match(w.logs.at(-1), /^Open Kanvas failed: action_failed: renderer_unavailable/)
  refuse = false
  assert.equal(await w.command('open'), 'Kanvas: X')
  assert.equal(w.host.callsOf('statusBar.update').at(-1).tone, 'neutral')
  rmSync(dir, { recursive: true })
})

test('New board from nothing: the first board in Orca, made in a free folder, found after a restart, opened and edited', async () => {
  const free = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-')), main2 = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-')), tree = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-'))
  const hidden = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-')), linked = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-')), junk = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-'))
  symlinkSync('/nonexistent/kanvas.json', path.join(linked, 'kanvas.json')) // a dangling link is a file there too
  writeFileSync(path.join(junk, 'kanvas.json'), 'not a board')
  const list = [ws('free', free, 'local', { name: 'My folder' }), ws('main', main2, 'local', { kind: 'worktree', projectId: 'p' }), ws('tree', tree, 'local', { kind: 'worktree', projectId: 'p' }),
    ws('hidden', hidden, 'local', { projectId: 'h' }), ws('linked', linked), ws('junk', junk), ws('remote', free, 'ssh:box')]
  const projects = { 'project.list': { projects: [{ id: 'p', name: 'project', kind: 'git', hostId: 'local', path: main2 }, { id: 'h', name: 'h', kind: 'folder', hostId: 'local', path: hidden, hidden: true }], truncated: false } }
  let w = await opener(list, null, projects)
  assert.deepEqual((await w.request('boards.list', {})).boards, [], 'no board anywhere yet')
  const dests = await w.request('board.destinations', {})
  assert.deepEqual(dests.map((d) => [d.workspace, d.label, d.existing]), [['free', 'My folder', null], ['main', 'project', null]])
  assert.ok(dests.every((d) => !('root' in d)))
  for (const bad of ['', '   ', 'x'.repeat(81), 'bell\u0007', null]) await assert.rejects(w.request('board.create', { title: bad, dest: 'free' }), /1 to 80 characters/)
  for (const dest of ['tree', 'hidden', 'linked', 'junk', 'remote', 'nope', '/tmp']) await assert.rejects(w.request('board.create', { title: 'X', dest }), /no longer free/)
  assert.deepEqual([files(free), files(tree), files(hidden), files(linked)], [[], [], [], ['kanvas.json']])

  const made = await w.request('board.create', { title: 'Website  relaunch', dest: 'free' })
  assert.deepEqual(made, { workspace: 'free' })
  assert.deepEqual(files(free), ['kanvas.json', 'kanvas.kanvas'])
  // The board is what the Kanvas CLI writes for a new board; the launcher is one of a kind.
  assert.equal(readFileSync(path.join(free, 'kanvas.json'), 'utf8'), '{\n  "kanvas": 1,\n  "title": "Website relaunch",\n  "groups": [],\n  "tasks": []\n}\n')
  assert.match(launcherOf(free), /^Kanvas for Orca: open this file in Orca[\s\S]*\nwebsite-relaunch [0-9a-f]{16}\n$/)
  assert.deepEqual(shown(w), opens('free'))
  // The same name again elsewhere: another launcher, so the two never mix.
  await w.request('board.create', { title: 'Website relaunch', dest: 'main' })
  assert.notEqual(launcherOf(main2), launcherOf(free))
  await assert.rejects(w.request('board.create', { title: 'Again', dest: 'free' }), /no longer free/)

  // After a restart (a new worker) both are found, the editor opens and edits them.
  w = await opener(list, null, projects)
  const titles = (await w.request('boards.list', {})).boards.filter((b) => b.name === 'free' || b.name === 'main').map((b) => b.title)
  assert.deepEqual(titles, ['Website relaunch', 'Website relaunch'])
  assert.equal((await w.request('board.locate', { launcher: launcherOf(free) })).workspace, 'free')
  const r = await w.request('board.read', { workspace: 'free', launcher: launcherOf(free) })
  const next = JSON.parse(r.text)
  next.groups.push({ id: 'WB', name: 'Web' })
  next.tasks.push({ id: 'WB-01', title: 'New home page', state: 'todo', group: 'WB' })
  assert.equal((await w.request('board.write', { workspace: 'free', launcher: launcherOf(free), ifMatch: r.etag, text: JSON.stringify(next, null, 2) + '\n' })).status, 200)
  if (KANVAS_PY) {
    cli(free, 'propose', 'WB', 'Contact form')
    assert.match(cli(free, 'status'), /Contact form/)
  }
  for (const d of [free, main2, tree, hidden, linked, junk]) rmSync(d, { recursive: true })
})

test('New board on a folder with a kanvas.json from `kanvas init`: only the launcher is added, the board is untouched', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-'))
  writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(SAMPLE))
  const before = readFileSync(path.join(dir, 'kanvas.json'))
  const w = await opener([ws('trail', dir, 'local', { name: 'trailhead' })], null)
  assert.deepEqual(await w.request('board.destinations', {}), [{ workspace: 'trail', label: 'trailhead', path: dir, existing: 'Trailhead' }])
  await w.request('board.create', { title: 'ignored', dest: 'trail' })
  assert.deepEqual(files(dir), ['kanvas.json', 'kanvas.kanvas'])
  assert.ok(readFileSync(path.join(dir, 'kanvas.json')).equals(before))
  assert.match(launcherOf(dir), /\ntrailhead [0-9a-f]{16}\n$/)
  assert.deepEqual(shown(w), opens('trail'))
  assert.deepEqual(await w.request('board.destinations', {}), [])
  rmSync(dir, { recursive: true })
})

test('New board never offers the folders of Orca itself (~/.orca), even through a link', async () => {
  // A home of its own for this test: the real ~/.orca is never read.
  const home = mkdtempSync(path.join(tmpdir(), 'kanvas-home-')), realHome = process.env.HOME
  const own = path.join(home, '.orca', 'some-folder'), plain = path.join(home, 'Documents', 'notes'), link = path.join(home, 'orca-link')
  for (const d of [own, plain]) mkdirSync(d, { recursive: true })
  symlinkSync(own, link)
  process.env.HOME = home
  try {
    const w = await opener([ws('own', own), ws('link', link), ws('plain', plain, 'local', { name: 'Notes' })], null)
    assert.deepEqual(await w.request('board.destinations', {}), [{ workspace: 'plain', label: 'Notes', path: path.join('~', 'Documents', 'notes'), existing: null }])
    await assert.rejects(w.request('board.create', { title: 'X', dest: 'own' }), /no longer free/)
    await assert.rejects(w.request('board.create', { title: 'X', dest: 'link' }), /no longer free/)
    assert.deepEqual(readdirSync(own), [])
  } finally {
    process.env.HOME = realHome
    rmSync(home, { recursive: true })
  }
})

test('creating never replaces a file nor follows a link, and leaves nothing half made', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-')), outside = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-'))
  writeFileSync(path.join(dir, 'kanvas.json'), 'keep me')
  await assert.rejects(main.createBoard(dir, 'X'), /already has/)
  assert.deepEqual(files(dir), ['kanvas.json'])
  assert.equal(readFileSync(path.join(dir, 'kanvas.json'), 'utf8'), 'keep me')
  rmSync(path.join(dir, 'kanvas.json'))
  symlinkSync(path.join(outside, 'kanvas.kanvas'), path.join(dir, 'kanvas.kanvas'))
  await assert.rejects(main.createBoard(dir, 'X'), /already has/)
  assert.deepEqual([files(dir), files(outside)], [['kanvas.kanvas'], []])
  for (const d of [dir, outside]) rmSync(d, { recursive: true })
})
