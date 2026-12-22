// `orca plugin test .`: the worker against copies of a fictional sample board (test/fixtures/trailhead.json) in
// temporary folders. With KANVAS_PY=<path to the Kanvas CLI's kanvas.py> it also checks lock and format
// compatibility with that CLI (docs/development.md says how to get it).
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, symlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as main from '../worker.mjs'
import { limited } from './limits.mjs'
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
  return limited(await mountWorker(main, { host }))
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

/** What the editor does with what does not fit in a message: parts, then the request that uses them. */
async function send(w, data, id = 'u') {
  for (let at = 0; at < data.length; at += 45 * 1024) await w.request('upload', { id, at, data: data.subarray(at, at + 45 * 1024).toString('base64') })
  return { id, size: data.length }
}

test('attachments: stored by content hash as the CLI names them, read back in chunks, refused when not an image', async () => {
  const dir = workspace(), w = await mounted(dir), at = { workspace: 'ws1', launcher: L }
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(main.CHUNK + 1000, 7)])
  const { path: ref } = await w.request('image.write', { ...at, upload: await send(w, png) })
  assert.match(ref, /^kanvas-files\/[0-9a-f]{16}\.png$/)
  const a = await w.request('image.read', { ...at, ref })
  const b = await w.request('image.read', { ...at, ref, offset: main.CHUNK })
  assert.equal(a.size, png.length)
  assert.ok(Buffer.concat([Buffer.from(a.data, 'base64'), Buffer.from(b.data, 'base64')]).equals(png))
  await assert.rejects(w.request('image.write', { ...at, upload: await send(w, Buffer.from('<svg/>'), 'v') }), /PNG, JPEG/)
  rmSync(dir, { recursive: true })
})

test('a board over a message is written from an upload, whole or not at all, with the same checks', async () => {
  const dir = workspace(), file = path.join(dir, 'kanvas.json'), w = await mounted(dir), at = { workspace: 'ws1', launcher: L }
  const { etag, text } = await w.request('board.read', at), before = readFileSync(file, 'utf8')
  const next = JSON.parse(text)
  next.tasks[0].desc = 'Señalización añadida según el guía. '.repeat(3000)
  const data = Buffer.from(JSON.stringify(next, null, 2) + '\n')
  await assert.rejects(w.request('board.write', { ...at, ifMatch: etag, text: data.toString() }), { code: 'too_large' }, 'Orca does not take it in one message')
  // Halfway, out of order, with a part missing, or from a worker that has restarted: nothing is written.
  const part = (id, at, size = 45000) => w.request('upload', { id, at, data: data.subarray(at, at + size).toString('base64') })
  await part('half', 0)
  await assert.rejects(w.request('board.write', { ...at, ifMatch: etag, upload: { id: 'half', size: data.length } }), /did not arrive whole/)
  await part('gap', 0)
  await assert.rejects(part('gap', 90000), /did not arrive whole/)
  await assert.rejects(w.request('board.write', { ...at, ifMatch: etag, upload: { id: 'never', size: data.length } }), /did not arrive whole/)
  assert.equal(readFileSync(file, 'utf8'), before)
  // Another version on disk: 409 with it, nothing written.
  const stale = await w.request('board.write', { ...at, ifMatch: '"old"', upload: await send(w, data) })
  assert.deepEqual([stale.status, stale.etag, stale.text], [409, etag, text])
  assert.equal(readFileSync(file, 'utf8'), before)
  // Whole: written as it is, byte by byte, and used once.
  const upload = await send(w, data)
  assert.equal((await w.request('board.write', { ...at, ifMatch: etag, upload })).status, 200)
  assert.ok(readFileSync(file).equals(data))
  await assert.rejects(w.request('board.write', { ...at, ifMatch: etag, upload }), /did not arrive whole/)
  rmSync(dir, { recursive: true })
})

test('a board over what Orca passes to an editor is refused with the reason, to read or to write', async () => {
  const dir = workspace(), file = path.join(dir, 'kanvas.json'), w = await mounted(dir), at = { workspace: 'ws1', launcher: L }
  const { etag, text } = await w.request('board.read', at), b = JSON.parse(text)
  const sized = (size) => { b.tasks[0].desc = ''; b.tasks[0].desc = 'x'.repeat(size - Buffer.byteLength(JSON.stringify(b))); return Buffer.from(JSON.stringify(b)) }
  const over = await w.request('board.write', { ...at, ifMatch: etag, upload: await send(w, sized(main.MAX_BOARD + 1)) })
  assert.equal(over.status, 413)
  assert.match(over.error, /1\.00 MB, and Orca passes at most 1 MB/)
  assert.equal(readFileSync(file, 'utf8'), text)
  // The largest one goes both ways.
  assert.equal((await w.request('board.write', { ...at, ifMatch: etag, upload: await send(w, sized(main.MAX_BOARD)) })).status, 200)
  assert.equal((await w.request('board.read', at)).status, 200)
  // Grown by the CLI.
  writeFileSync(file, sized(1.5 * 1024 * 1024))
  const read = await w.request('board.read', at)
  assert.deepEqual([read.status, read.text], [413, undefined])
  assert.match(read.error, /1\.50 MB/)
  rmSync(dir, { recursive: true })
})

test('uploads are bounded: one, all together, and in time', async () => {
  const MB = 1024 * 1024, mega = Buffer.alloc(MB).toString('base64'), up = main.uploads(80)
  const fill = (id, n) => { for (let i = 0; i < n; i++) up.add(id, i * MB, mega) }
  fill('a', 10)
  assert.throws(() => up.add('a', 10 * MB, mega), /More than 10 MB/)
  assert.throws(() => up.take('a', 10 * MB), /did not arrive whole/, 'and it is gone')
  for (const id of ['b', 'c', 'd', 'e']) fill(id, 10)
  assert.throws(() => up.add('f', 0, mega), /Too much/)
  assert.equal(up.take('b', 10 * MB).length, 10 * MB)
  up.add('f', 0, mega)
  await new Promise((r) => setTimeout(r, 200))
  assert.throws(() => up.take('f', MB), /did not arrive whole/, 'left halfway')
  fill('g', 10)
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
  return limited(await mountWorker(main, { host }))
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

test('one board per project: the main checkout; copies with the same launcher text all stay, told apart by folder', () => {
  const b = (id, extra) => ({ id, kind: 'worktree', projectId: 'p', path: `/w/${id}`, real: `/w/${id}`, launcher: id, label: 'Board', detail: id, born: 0, ...extra })
  const roots = new Map([['p', '/w/main'], ['q', '/q']])
  const pick = (found) => main.pickBoards(found, { roots }).map((x) => x.id)
  assert.deepEqual(pick([b('dev'), b('main')]), ['main'])
  assert.deepEqual(pick([b('a'), b('b')]), ['a', 'b'])
  assert.deepEqual(pick([b('f1', { kind: 'folder', launcher: 'copy' }), b('f2', { kind: 'folder', launcher: 'copy' }), b('f3', { kind: 'folder' })]), ['f1', 'f3', 'f2'])
  // A project whose board lives only in its worktrees (none in the main checkout), two of them with the same launcher.
  // The oldest launcher is the original: first, and the others marked as copies.
  const same = [b('wt1', { launcher: 'same', born: 20 }), b('wt3', { launcher: 'same', born: 30 }), b('wt2', { launcher: 'same', born: 10 })]
  assert.deepEqual(main.pickBoards(same, { roots }).map((x) => [x.id, x.detail, !!x.copy]), [['wt2', 'wt2', false], ['wt1', 'copy · wt1', true], ['wt3', 'copy · wt3', true]])
  assert.deepEqual(pick([b('wt2', { launcher: 'same' }), b('main', { launcher: 'same' }), b('wt1', { launcher: 'same' })]), ['main'])
})

test('the selector lists the valid local boards by name, homonyms told apart, and writes nothing while looking', async () => {
  const web = boardDir('web launcher', { title: 'Website relaunch' })
  const one = boardDir('one launcher', { title: 'Field notes' }), two = boardDir('two launcher', { title: 'Field notes' })
  const hid = boardDir('hidden launcher', { title: 'Hidden' })
  const broken = boardDir('broken launcher')
  writeFileSync(path.join(broken, 'kanvas.json'), '{ not json')
  const half = workspace()
  rmSync(path.join(half, 'kanvas.kanvas'))
  // Two copies of one board, the second made later (clocks of file systems can be coarse): that one is the copy.
  const copyA = boardDir('copied launcher', { title: 'Copy' })
  await new Promise((r) => setTimeout(r, 20))
  const copyB = boardDir('copied launcher', { title: 'Copy' })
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
  assert.deepEqual(boards.map((b) => [b.name, b.title]), [['copyA', 'Copy'], ['copyB', 'Copy'], ['one', 'Field notes'], ['two', 'Field notes'], ['web', 'Website relaunch']])
  assert.equal(new Set(boards.map((b) => b.detail)).size, boards.length, 'every board told apart by its workspace and folder')
  assert.match(boards[4].detail, /^website · /)
  assert.match(boards[1].detail, /^copy · copyB · /)
  // A tab of a board not offered (a hidden project's) still finds itself in the list, so it is not taken for closed.
  const mine = await w.request('boards.list', { workspace: 'hid', launcher: 'hidden launcher' })
  assert.deepEqual(mine.boards.map((b) => b.name), ['hid', 'copyA', 'copyB', 'one', 'two', 'web'])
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
    assert.deepEqual(w.host.callsOf('statusBar.update').at(-1), { id: 'open', text: 'Kanvas', tone: 'neutral', tooltip: 'Kanvas: choose a board or make one' })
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

// Agents in worktrees: the agent.launch.before hook points the Kanvas CLI at the project's board.
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd: dir, encoding: 'utf8' })
async function launcher(project, tree, { results = {}, projectBoard = true } = {}) {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [
        { id: 'identity:wt2:local:0b7c1d2e-3f40-4a51-8b62-7c83d94ea5f6', kind: 'worktree', projectId: 'p', name: 'main', path: project, branch: 'main', hostId: 'local' },
        { id: 'identity:wt2:local:1c8d2e3f-4051-4b62-9c73-8d94ea5fb607', kind: 'worktree', projectId: 'p', name: 'feature', path: tree, branch: 'feature', hostId: 'local' },
        { id: 'identity:wt2:ssh:2d9e3f40-5162-4c73-ad84-9ea5fb60c718', kind: 'worktree', projectId: 'p', name: 'remote', path: '/srv/remote', branch: 'feature', hostId: 'ssh:box' },
        { id: 'q::' + tree, kind: 'worktree', projectId: 'q', name: 'other', path: tree, branch: 'x', hostId: 'local' },
      ], truncated: false },
      'project.list': { projects: [{ id: 'p', name: 'trailhead', kind: 'git', hostId: 'local', path: project }, { id: 'q', name: 'empty', kind: 'git', hostId: 'local', path: projectBoard ? tree + '-none' : project }], truncated: false },
      'statusBar.update': { ok: true },
      ...results,
    },
  })
  return limited(await mountWorker(main, { host, hooks: ['agent.launch.before'] }))
}
const launch = (workspaceId, extra = {}) => ({ agent: 'claude', workspaceId, workspaceKind: 'worktree', command: 'claude', env: {}, ...extra })
// The hook names a workspace by Orca's internal id, project id and path; workspace.list gives worktrees an identity id.
const inside = (dir, project = 'p') => `${project}::${dir}`

test('an agent launched in a worktree gets KANVAS_BOARD: the board of its project, from what Orca says of the project', async () => {
  const project = workspace(), tree = workspace()
  writeFileSync(path.join(tree, 'kanvas.kanvas'), 'another launcher')
  const w = await launcher(project, tree)
  const fire = (event) => w.hooks.fire('agent.launch.before', event)
  const env = (d) => (d.kind === 'continue' ? d.event.env : d)
  assert.deepEqual(env(await fire(launch(inside(tree), { env: { OTHER: '1' } }))), { OTHER: '1', KANVAS_BOARD: path.join(project, 'kanvas.json') })
  assert.match(w.logs.at(-1), /^agent launched in workspace p::.*: KANVAS_BOARD set/)
  // A worktree with no identity keeps that same internal id in workspace.list.
  const plain = { id: inside(tree), kind: 'worktree', projectId: 'p', name: 'feature', path: tree, branch: 'feature', hostId: 'local' }
  const w1 = await launcher(project, tree, { results: { 'workspace.list': { workspaces: [plain], truncated: false } } })
  assert.deepEqual(env(await w1.hooks.fire('agent.launch.before', launch(inside(tree)))), { KANVAS_BOARD: path.join(project, 'kanvas.json') })
  // Left as it comes: one already set, the main checkout, a folder, no workspace, a remote one, a project without board.
  assert.deepEqual(env(await fire(launch(inside(tree), { env: { KANVAS_BOARD: '/elsewhere/kanvas.json' } }))), { KANVAS_BOARD: '/elsewhere/kanvas.json' })
  for (const event of [launch(inside(project)), launch(inside(tree), { workspaceKind: 'folder' }), launch(null, { workspaceKind: null }), launch(inside('/srv/remote')), launch(inside(tree, 'q')), launch(inside('/gone')), launch(inside(tree, 'other'))]) {
    assert.deepEqual(await fire(event), { kind: 'continue', event }, JSON.stringify(event))
  }
  // A project whose own folder has no valid board (a missing launcher, a board that cannot be read): nothing either.
  for (const [name, text] of [['kanvas.kanvas', null], ['kanvas.json', '{ not json']]) {
    const p = workspace(), w2 = await launcher(p, tree)
    if (text === null) rmSync(path.join(p, name)); else writeFileSync(path.join(p, name), text)
    assert.deepEqual(await w2.hooks.fire('agent.launch.before', launch(inside(tree))), { kind: 'continue', event: launch(inside(tree)) }, name)
    rmSync(p, { recursive: true })
  }
  assert.deepEqual(w.refusals, [])
  for (const d of [project, tree]) rmSync(d, { recursive: true })
})

test('the launch hook never refuses nor holds a launch: a host error or a slow host lets it go on unchanged', async () => {
  const project = workspace(), tree = workspace()
  for (const results of [{ 'workspace.list': () => { throw hostError('unavailable') } }, { 'workspace.list': () => new Promise((r) => setTimeout(r, 2500, { workspaces: [], truncated: false })) }]) {
    const w = await launcher(project, tree, { results })
    assert.deepEqual(await w.hooks.fire('agent.launch.before', launch(inside(tree))), { kind: 'continue', event: launch(inside(tree)) })
    // The hook answered by itself: Orca's 2 s deadline was not reached (a timeout lands in the logs).
    assert.deepEqual(w.logs.filter((l) => /timed out|skipped/.test(l)), [])
  }
  for (const d of [project, tree]) rmSync(d, { recursive: true })
})

// The whole case with the real Kanvas CLI 0.5.0, in a temporary git repository and a worktree made before the plugin
// starts: with kanvas.json committed (the worktree has its own copy, which the CLI took) and not committed (the
// worktree has none, and the CLI found no board at all).
for (const committed of [true, false]) {
  test(`agents in a git worktree write to the main board with the Kanvas CLI 0.5.0, board ${committed ? 'committed' : 'not in git'}`, { skip: noCli }, async () => {
    const project = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-repo-')), tree = project + '-feature', state = project + '-state'
    git(project, 'init', '-q')
    writeFileSync(path.join(project, 'README.md'), 'A project\n')
    writeFileSync(path.join(project, 'kanvas.json'), readFileSync(SAMPLE))
    writeFileSync(path.join(project, 'kanvas.kanvas'), L)
    git(project, 'add', committed ? '.' : 'README.md')
    git(project, 'commit', '-q', '-m', 'start')
    git(project, 'worktree', 'add', '-q', '-b', 'feature', tree)
    const treeFiles = files(tree)
    assert.equal(treeFiles.includes('kanvas.json'), committed)
    const propose = (env, title) => {
      try {
        return execFileSync('python3', ['-I', KANVAS_PY, '--as', 'claude', 'propose', 'MP', title], { cwd: tree, encoding: 'utf8', stdio: 'pipe',
          env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'KANVAS_BOARD')), PYTHONDONTWRITEBYTECODE: '1', KANVAS_STATE_DIR: state, ...env } })
      } catch (e) { return `${e.stdout}${e.stderr}` }
    }
    const titles = (dir) => JSON.parse(readFileSync(path.join(dir, 'kanvas.json'), 'utf8')).tasks.map((t) => t.title)
    // The failure, without KANVAS_BOARD: the worktree's own copy changes, or there is no board at all.
    const out = propose({}, 'Proposed without the hook')
    if (committed) assert.ok(titles(tree).includes('Proposed without the hook'))
    else assert.match(out, /No kanvas\.json found here or in any parent directory/)
    assert.ok(!titles(project).includes('Proposed without the hook'))
    // The plugin starts now; the hook gives the agent launched in that worktree the main board.
    const w = await launcher(project, tree)
    const d = await w.hooks.fire('agent.launch.before', launch(inside(tree)))
    assert.equal(d.kind, 'continue')
    assert.deepEqual(d.event.env, { KANVAS_BOARD: path.join(project, 'kanvas.json') })
    const before = committed ? readFileSync(path.join(tree, 'kanvas.json')) : null
    propose(d.event.env, 'Proposed with the hook')
    assert.ok(titles(project).includes('Proposed with the hook'))
    // Nothing written in the worktree: its copy (if any) as it was, no new file.
    assert.deepEqual(files(tree), treeFiles)
    if (committed) assert.deepEqual(readFileSync(path.join(tree, 'kanvas.json')), before)
    for (const dir of [tree, project, state]) rmSync(dir, { recursive: true, force: true })
  })
}

// The status bar item counts what waits for the person on every board offered, with no Kanvas tab open.
const until = async (fn, what, ms = 8000) => {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 50))) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
  }
}
const item = (w) => w.host.callsOf('statusBar.update').at(-1)

test('the status bar item counts what waits on the boards offered, per board in its tooltip, kept up to date', async () => {
  const a = workspace(), b = boardDir('B launcher', { title: 'Beta' })
  writeFileSync(path.join(a, 'kanvas.kanvas'), 'A launcher')
  const w = await opener([ws('A', a), ws('B', b)], ctx('A'))
  await until(() => item(w)?.text === 'Kanvas · 2', 'Kanvas · 2')
  assert.deepEqual(item(w), { id: 'open', tone: 'neutral', text: 'Kanvas · 2', tooltip: 'Kanvas: 2 waiting for you (Trailhead: 1 waiting for your reply, 1 to review)' })
  // An agent finishes a task on the other board (no tab open): it shows within a few seconds.
  const beta = JSON.parse(readFileSync(path.join(b, 'kanvas.json'), 'utf8'))
  beta.tasks.push({ id: 'BT-01', title: 'Done by an agent', state: 'review' })
  writeFileSync(path.join(b, 'kanvas.json'), JSON.stringify(beta))
  await until(() => item(w)?.text === 'Kanvas · 3', 'Kanvas · 3', main.COUNT_MS * 3)
  assert.match(item(w).tooltip, /^Kanvas: 3 waiting for you \(Beta: 1 to review; Trailhead: 1 waiting for your reply, 1 to review\)$/)
  // Nothing left: just Kanvas.
  writeFileSync(path.join(a, 'kanvas.json'), JSON.stringify({ kanvas: 1, title: 'A', groups: [], tasks: [] }))
  writeFileSync(path.join(b, 'kanvas.json'), JSON.stringify({ kanvas: 1, title: 'Beta', groups: [], tasks: [] }))
  await until(() => item(w)?.text === 'Kanvas', 'Kanvas', main.COUNT_MS * 3)
  assert.deepEqual(item(w), { id: 'open', tone: 'neutral', text: 'Kanvas', tooltip: 'Kanvas: choose a board or make one' })
  assert.deepEqual(w.refusals, [])
  w.deactivate()
  for (const d of [a, b]) rmSync(d, { recursive: true })
})

test('the count never hides a warning: Open Kanvas failures and invalid approval configs keep their tooltip until cleared', async () => {
  let refuse = true
  const dir = workspace()
  const w = await opener([ws('ws1', dir)], null, { 'editor.open': () => { if (refuse) throw hostError('action_failed', 'renderer_unavailable'); return { opened: true } } })
  await until(() => item(w)?.text === 'Kanvas · 2', 'the count')
  await assert.rejects(w.command('open'), /renderer_unavailable/)
  assert.deepEqual([item(w).text, item(w).tone], ['Kanvas · 2', 'warning'])
  assert.match(item(w).tooltip, /could not open: renderer_unavailable/)
  // An agent's change recounts, and the warning stays.
  const sample = JSON.parse(readFileSync(path.join(dir, 'kanvas.json'), 'utf8'))
  sample.tasks.find((t) => t.state === 'review').state = 'done'
  writeFileSync(path.join(dir, 'kanvas.json'), JSON.stringify(sample))
  await until(() => item(w)?.text === 'Kanvas · 1', 'Kanvas · 1', main.COUNT_MS * 3)
  assert.equal(item(w).tone, 'warning')
  refuse = false
  await w.command('open')
  assert.deepEqual([item(w).text, item(w).tone], ['Kanvas · 1', 'neutral'])
  assert.match(item(w).tooltip, /^Kanvas: 1 waiting for you/)
  w.deactivate()
  // An invalid approvals config: its warning comes first, and the count still shows.
  const config = path.join(process.env.KANVAS_FOR_ORCA_HOME, 'approvals.json')
  writeFileSync(config, '{ "version": 2 }')
  try {
    const w2 = await opener([ws('ws1', dir)], null)
    await until(() => item(w2)?.tone === 'warning' && item(w2)?.text === 'Kanvas · 1', 'warning with the count')
    assert.match(item(w2).tooltip, /agent approvals are off because the config is not valid/)
    w2.deactivate()
  } finally { rmSync(config) }
  rmSync(dir, { recursive: true })
})

test('with no board, Open Kanvas says where to make one until a board is there, then the item counts again', async () => {
  const bare = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-')), list = [ws('bare', bare)]
  const w = await opener(list, null)
  assert.match(await w.command('open'), /^No Kanvas board yet/)
  assert.equal(item(w).tone, 'accent')
  writeFileSync(path.join(bare, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(bare, 'kanvas.kanvas'), L)
  await w.request('boards.list', {}) // the list is read again (here at once, else within a minute)
  await until(() => item(w)?.text === 'Kanvas · 2', 'the count', main.COUNT_MS * 3)
  assert.equal(item(w).tone, 'neutral')
  w.deactivate()
  rmSync(bare, { recursive: true })
})

// The page's own definition (waitingIn in editor/kanvas.html, with what it uses), taken from the shipped page.
function pageWaiting() {
  const page = readFileSync(path.join(here, '..', 'editor', 'kanvas.html'), 'utf8')
  const pick = (start) => {
    const at = page.indexOf(start)
    assert.ok(at >= 0 && page.indexOf(start, at + 1) < 0, `once in the page: ${start}`)
    return page.slice(at, start.startsWith('function') ? page.indexOf('\n}\n', at) + 2 : page.indexOf('\n', at))
  }
  const code = ['const isObj =', 'function normalize(', 'const QUESTION =', 'function openQuestion(', 'function waitingIn('].map(pick).join('\n')
  const waitingIn = new Function(`${code}\nreturn (b) => waitingIn(normalize(b));`)()
  return (b) => { const w = waitingIn(structuredClone(b)); return { asks: w.filter((x) => x.state === 'ask').length, reviews: w.filter((x) => x.state === 'review').length } }
}

test('the status bar counts what the page bell counts: the same definition on the sample board and its edge cases', () => {
  const sample = JSON.parse(readFileSync(SAMPLE, 'utf8'))
  const at = '2026-01-01T00:00:00Z', q = (by, text = 'Question: which trail?') => ({ at, by, text })
  const cases = [
    { state: 'doing', notes: [q('claude')] },
    { state: 'doing', notes: [q('human')] },
    { state: 'doing', notes: [q('claude'), { at, by: 'human', text: 'East one' }] },
    { state: 'doing', notes: [q('claude', 'question: lower case')] },
    { state: 'doing', notes: [q('claude'), 'junk'] },
    { state: 'doing', notes: [q(undefined)] },
    { state: 'doing' },
    { notes: [q('claude')] },
    { state: 'todo', notes: [q('claude')] },
    { state: 'review' },
    { state: 'review', notes: [q('claude')] },
    { state: 'done', notes: [q('claude')] },
  ]
  const boards = [sample, ...cases.map((x, i) => ({ kanvas: 1, title: `case ${i}`, groups: [], tasks: [{ id: `T-${i + 1}`, title: 'Case', ...x }, { id: 'T-99', title: 'Other', state: 'review' }, 'junk'] }))]
  const page = pageWaiting()
  assert.deepEqual(boards.map((b) => main.waiting(b)), boards.map(page))
  assert.deepEqual(main.waiting(sample), { asks: 1, reviews: 1 }, 'the bell of the sample shows 2 (ui.test.mjs)')
})

// A project whose board lives only in its worktrees, committed: a worktree made from that branch carries the same
// kanvas.kanvas. Every copy is offered, each tab opens the one chosen, and the count takes one copy.
test('copies of a board in worktrees (no board in the main checkout): all offered, the oldest first and counted, the chosen one opened and written', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-')), chat = mkdtempSync(path.join(tmpdir(), 'kanvas-orca-'))
  const X = 'kanvas for orca: copied with the branch abc123\n'
  // feature-a holds the board people use; feature-b is a worktree made later from the branch: a copy with no cards,
  // checked out just now. Its launcher is the newer one (made later, and changed later where the system gives no
  // creation time).
  const wt1 = workspace()
  writeFileSync(path.join(wt1, 'kanvas.kanvas'), X)
  utimesSync(path.join(wt1, 'kanvas.kanvas'), new Date(Date.now() - 60000), new Date(Date.now() - 60000))
  await new Promise((r) => setTimeout(r, 20))
  const wt2 = workspace()
  writeFileSync(path.join(wt2, 'kanvas.kanvas'), X)
  writeFileSync(path.join(wt2, 'kanvas.json'), JSON.stringify({ ...JSON.parse(readFileSync(SAMPLE, 'utf8')), tasks: [] }, null, 2) + '\n')
  let focus = null
  const list = [ws('root', root, 'local', { kind: 'worktree', projectId: 'p', name: 'main' }), ws('wt2', wt2, 'local', { kind: 'worktree', projectId: 'p', name: 'feature-b' }),
    ws('wt1', wt1, 'local', { kind: 'worktree', projectId: 'p', name: 'feature-a' }), ws('chat', chat)]
  const w = await opener(list, () => (focus ? ctx(focus) : null), { 'project.list': { projects: [{ id: 'p', name: 'trailhead', kind: 'git', hostId: 'local', path: root }], truncated: false } })
  // Both copies are offered (before, neither was): the original first, the other marked as a copy.
  const { boards } = await w.request('boards.list', {})
  assert.deepEqual(boards.map((b) => b.name), ['wt1', 'wt2'])
  assert.match(boards[0].detail, /^feature-a · /)
  assert.match(boards[1].detail, /^copy · feature-b · /)
  // Open Kanvas from a chat, nothing chosen yet: the original.
  await w.command('open')
  assert.deepEqual(shown(w), opens('wt1'))
  assert.equal((await w.request('board.locate', { launcher: X })).workspace, 'wt1')
  // The count takes each board once, from the original: its 2, not the copy's 0.
  await until(() => item(w)?.text === 'Kanvas · 2', 'Kanvas · 2')
  assert.match(item(w).tooltip, /^Kanvas: 2 waiting for you \([^;]*: 1 waiting for your reply, 1 to review\)$/)
  // Chosen in the selector from a chat (no workspace focused): the new tab finds exactly that copy.
  await w.request('board.open', { target: 'wt2' })
  assert.deepEqual(shown(w), opens('wt1', 'wt2'))
  assert.equal((await w.request('board.locate', { launcher: X })).workspace, 'wt2')
  const r = await w.request('board.read', { workspace: 'wt2', launcher: X })
  const edited = JSON.parse(r.text)
  edited.title = 'Edited in the tab of feature-b'
  const before1 = readFileSync(path.join(wt1, 'kanvas.json'), 'utf8')
  assert.equal((await w.request('board.write', { workspace: 'wt2', launcher: X, ifMatch: r.etag, text: JSON.stringify(edited, null, 2) + '\n' })).status, 200)
  assert.equal(JSON.parse(readFileSync(path.join(wt2, 'kanvas.json'), 'utf8')).title, 'Edited in the tab of feature-b')
  assert.equal(readFileSync(path.join(wt1, 'kanvas.json'), 'utf8'), before1, 'the other copy is never written')
  // Open Kanvas from a chat, the copy chosen last: the original. The copy's own tab stays as it is.
  await w.command('open')
  assert.deepEqual(shown(w).editor.at(-1), { workspaceId: 'wt1', path: 'kanvas.kanvas' })
  await w.request('board.open', { target: 'wt1' })
  assert.equal((await w.request('board.locate', { launcher: X })).workspace, 'wt1')
  // A tab that asks with no choice pending: its focused workspace, else a refusal that says what to do, never a guess.
  await assert.rejects(w.request('board.locate', { launcher: X }), /2 workspaces have this same kanvas\.kanvas \(copies of one board: feature-b, feature-a\)\. Choose the one you want in the board menu or the Kanvas panel/)
  focus = 'wt2'
  assert.equal((await w.request('board.locate', { launcher: X })).workspace, 'wt2')
  // With the board in the main checkout too, it wins, as before.
  writeFileSync(path.join(root, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(root, 'kanvas.kanvas'), X)
  assert.deepEqual((await w.request('boards.list', {})).boards.map((b) => b.name), ['root'])
  assert.deepEqual(w.refusals, [])
  w.deactivate()
  for (const d of [root, wt1, wt2, chat]) rmSync(d, { recursive: true })
})
