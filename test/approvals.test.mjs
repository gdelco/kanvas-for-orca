// `orca plugin test .`: optional agent approvals (approvals.mjs) through the real worker. A stand-in `orca` CLI in
// a temporary folder records what it is asked; the config and registries live in a temporary home; nothing
// reaches the real Orca, the real config or the network.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as main from '../worker.mjs'
import { limited } from './limits.mjs'
import * as approvals from '../approvals.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const SAMPLE = path.join(here, 'fixtures', 'trailhead.json')
const AUTOMATION_A = '11111111-2222-4333-8444-555555555555'
const AUTOMATION_B = '99999999-8888-4777-8666-555555555555'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function setup() {
  const home = mkdtempSync(path.join(tmpdir(), 'kanvas-approvals-home-'))
  process.env.KANVAS_FOR_ORCA_HOME = home
  const bin = mkdtempSync(path.join(tmpdir(), 'kanvas-fake-orca-'))
  const fake = path.join(bin, 'orca')
  // Records its arguments, one call per line, and answers as `orca automations run --json` does (or fails).
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\0' "$@" >> "${bin}/calls"\nprintf '\\n' >> "${bin}/calls"\nenv | sort > "${bin}/env"\nif [ -e "${bin}/fail" ]; then echo '{"ok":false,"error":{"message":"Orca is not running"}}'; exit 1; fi\necho '{"ok":true,"result":{"run":{"id":"run-1","status":"dispatching"},"runId":"run-1"}}'\n`)
  chmodSync(fake, 0o755)
  const calls = () => existsSync(path.join(bin, 'calls')) ? readFileSync(path.join(bin, 'calls'), 'utf8').split('\0\n').filter(Boolean).map((l) => l.split('\0')) : []
  const board = (title = 'Trailhead') => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-approve-'))
    const b = JSON.parse(readFileSync(SAMPLE, 'utf8'))
    b.title = title
    writeFileSync(path.join(dir, 'kanvas.json'), JSON.stringify(b, null, 2) + '\n')
    writeFileSync(path.join(dir, 'kanvas.kanvas'), `${title} launcher`)
    return dir
  }
  const config = (value) => writeFileSync(path.join(home, 'approvals.json'), typeof value === 'string' ? value : JSON.stringify(value, null, 2))
  // Every worker of the test stops (its watchers and timers too) before its folders go.
  const cleanup = async () => {
    for (const w of live.splice(0)) await w.deactivate()
    delete process.env.KANVAS_FOR_ORCA_HOME
    rmSync(home, { recursive: true, force: true }); rmSync(bin, { recursive: true, force: true })
  }
  return { home, bin, fake, calls, board, config, cleanup }
}

const live = []
async function worker(dirs) {
  const host = mockHost({ results: {
    'workspace.list': { workspaces: dirs.map((d, i) => ({ id: `ws${i}`, kind: 'folder', name: path.basename(d), path: d, branch: null, hostId: 'local' })), truncated: false },
    'workspace.readContext': null, 'workspace.open': { opened: true }, 'editor.open': { opened: true }, 'statusBar.update': { ok: true },
  } })
  const w = limited(await mountWorker(main, { host }))
  live.push(w)
  return w
}

/** What the editor sends for an explicit Approve of `ids` (the page's own change, then its save). */
async function approve(w, i, dir, ids, change = (b) => { for (const id of ids) b.tasks.find((t) => t.id === id).state = 'todo' }) {
  const launcher = readFileSync(path.join(dir, 'kanvas.kanvas'), 'utf8')
  const r = await w.request('board.read', { workspace: `ws${i}`, launcher })
  const b = JSON.parse(r.text)
  change(b)
  const out = await w.request('board.write', { workspace: `ws${i}`, launcher, ifMatch: r.etag, text: JSON.stringify(b, null, 2) + '\n', ...(ids ? { approve: ids } : {}) })
  assert.equal(out.status, 200)
}
const edit = (w, i, dir, change) => approve(w, i, dir, null, change)
const registry = (dir) => {
  const file = approvals.registryOf(path.join(dir, 'kanvas.json'))
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}
async function until(fn, what, ms = 15000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(100)
  }
}

test('off by default: with no config an Approve only changes the board; nothing is recorded or started', async () => {
  const t = setup()
  try {
    const dir = t.board(), w = await worker([dir])
    await approve(w, 0, dir, ['AP-03'])
    await sleep(300)
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'kanvas.json'), 'utf8')).tasks.find((x) => x.id === 'AP-03').state, 'todo')
    assert.deepEqual(readdirSync(t.home), [], 'no registry, no state folder')
    assert.deepEqual(readdirSync(dir).sort(), ['kanvas.json', 'kanvas.kanvas'], 'nothing new in the project')
    assert.match(w.logs.join('\n'), /approved AP-03: agent approvals are off for this board/)
    assert.deepEqual(t.calls(), [])
    assert.deepEqual(await w.request('approvals.status', {}), { state: 'off', config: path.join(t.home, 'approvals.json'), error: null, boards: [], receiver: path.join(t.home, 'approvals.mjs') })
    assert.deepEqual(readdirSync(t.home), [], 'no receiver copy either while approvals are not configured')
    assert.deepEqual((await approvals.cli(['pending', '--board', path.join(dir, 'kanvas.json')])).out, [])
  } finally { await t.cleanup() }
})

test('the config is checked strictly: anything wrong keeps approvals off and says why', async () => {
  const t = setup()
  try {
    const dir = t.board(), file = path.join(dir, 'kanvas.json')
    const good = { board: file, automation: AUTOMATION_A }
    const bad = [
      ['{ nope', /JSON/],
      [{ version: 2, boards: [] }, /version must be 1/],
      [{ version: 1, boards: [good], extra: true }, /unknown keys: extra/],
      [{ version: 1, boards: [{ ...good, prompt: 'do things' }] }, /unknown keys: prompt/],
      [{ version: 1, boards: [{ ...good, automation: 'not-a-uuid' }] }, /full id \(UUID\)/],
      [{ version: 1, boards: [{ ...good, board: 'kanvas.json' }] }, /absolute path/],
      [{ version: 1, boards: [{ ...good, board: path.join(dir, 'other.json') }] }, /absolute path of a kanvas.json/],
      [{ version: 1, boards: [{ ...good, board: path.join(dir, 'gone', 'kanvas.json') }] }, /does not exist/],
      [{ version: 1, boards: [good, good] }, /listed twice/],
      [{ version: 1, boards: [good], orcaCli: '/bin/sh' }, /orcaCli must be an absolute path to orca/],
      [{ version: 1, boards: [good], delaySeconds: 1 }, /delaySeconds/],
    ]
    for (const [value, why] of bad) {
      t.config(value)
      const cfg = await approvals.readConfig()
      assert.match(cfg.error, why)
      assert.equal(await approvals.entryFor(file), null)
    }
    // A worker meets the broken config: a warning in the status bar, nothing recorded.
    t.config({ version: 1, boards: [{ ...good, automation: 'x' }] })
    const w = await worker([dir])
    await approve(w, 0, dir, ['AP-03'])
    assert.match(w.host.callsOf('statusBar.update').at(-1).tooltip, /agent approvals are off because the config is not valid/)
    assert.equal(registry(dir), null)
    assert.equal((await w.request('approvals.status', {})).state, 'invalid')
    // Corrected, broken again and deleted, with nothing else done: the warning goes and comes by itself.
    const warned = () => /agent approvals are off/.test(w.host.callsOf('statusBar.update').at(-1).tooltip)
    for (const [change, want] of [[() => t.config({ version: 1, boards: [] }), false], [() => t.config({ version: 2 }), true], [() => rmSync(path.join(t.home, 'approvals.json')), false]]) {
      change()
      for (let i = 0; i < 100 && warned() !== want; i++) await sleep(100)
      assert.equal(warned(), want)
    }
    // A config inside the project means nothing.
    writeFileSync(path.join(dir, 'approvals.json'), JSON.stringify({ version: 1, boards: [good] }))
    t.config({ version: 1, boards: [] })
    await approve(w, 0, dir, ['LN-03'])
    assert.equal(registry(dir), null)
    assert.deepEqual(t.calls(), [])
  } finally { await t.cleanup() }
})

test('on for one board: only explicit approvals, undone ones dropped, a waiting one waits, then one run with fixed arguments', { timeout: 90000 }, async () => {
  const t = setup()
  try {
    const dir = t.board(), file = path.join(dir, 'kanvas.json')
    t.config({ version: 1, boards: [{ board: file, automation: AUTOMATION_A }], orcaCli: t.fake, delaySeconds: 6 })
    const w = await worker([dir])
    // A plain move to To do (a drag) is no approval.
    await edit(w, 0, dir, (b) => { b.tasks.find((x) => x.id === 'LN-03').state = 'todo' })
    assert.equal(registry(dir), null)
    // Approve, then Undo before the delay: dropped.
    await approve(w, 0, dir, ['AP-03'])
    assert.deepEqual(registry(dir).approvals.map((a) => [a.task, a.status, a.editor]), [['AP-03', 'pending', 'test-panel']])
    await edit(w, 0, dir, (b) => { b.tasks.find((x) => x.id === 'AP-03').state = 'proposed' })
    assert.deepEqual(registry(dir).approvals.map((a) => [a.task, a.status, a.reason]), [['AP-03', 'dropped', 'undone: back in Proposed']])
    // An approval that names a card this write did not move from Proposed records nothing.
    await approve(w, 0, dir, ['MP-01'], () => {})
    assert.equal(registry(dir).approvals.length, 1)
    // A ready card (no unfinished dependency) and a blocked one (AP-03 waits for AP-02 and MP-04).
    const b0 = JSON.parse(readFileSync(file, 'utf8'))
    b0.tasks.push({ id: 'LN-04', title: 'Press kit for the clubs', state: 'proposed', group: 'LN', at: '2026-10-27T09:00:00Z', by: 'codex' })
    writeFileSync(file, JSON.stringify(b0, null, 2) + '\n')
    await approve(w, 0, dir, ['AP-03', 'LN-04'])
    const sent = await until(() => registry(dir)?.notices.find((n) => n.status === 'sent'), 'a notice sent')
    assert.deepEqual(sent.tasks, ['LN-04'])
    assert.equal(sent.automation, AUTOMATION_A)
    assert.deepEqual(registry(dir).approvals.map((a) => [a.task, a.status]), [['AP-03', 'dropped'], ['AP-03', 'waiting'], ['LN-04', 'noticed']])
    assert.deepEqual(registry(dir).approvals[1].waitingOn, ['AP-02', 'MP-04'])
    // The CLI got fixed arguments only: nothing from the board, a small environment.
    assert.deepEqual(t.calls(), [['automations', 'run', '--id', AUTOMATION_A, '--json']])
    const env = readFileSync(path.join(t.bin, 'env'), 'utf8')
    assert.ok(!/Press kit|LN-04|KANVAS_FOR_ORCA_HOME/.test(env), 'no card text, id or test variable in the environment')
    // The registry lives in the person's home, never in the project.
    assert.deepEqual(readdirSync(dir).sort(), ['kanvas.json', 'kanvas.kanvas'])
    assert.ok(approvals.registryOf(file).startsWith(t.home + path.sep))

    // The agent: pending, claim once, a second claim is a duplicate.
    const pending = (await approvals.cli(['pending', '--board', file])).out
    assert.deepEqual(pending, [sent.id])
    const claimed = await approvals.cli(['claim', sent.id, '--board', file])
    assert.equal(claimed.code, 0)
    assert.deepEqual(claimed.out.ready, ['LN-04'])
    assert.match(claimed.out.scope, /Only these cards/)
    assert.equal((await approvals.cli(['claim', sent.id, '--board', file])).code, 3)
    assert.deepEqual((await approvals.cli(['pending', '--board', file])).out, [])

    // The blocked card's dependencies get done by other hands (the CLI, an agent): its own notice follows.
    const b1 = JSON.parse(readFileSync(file, 'utf8'))
    for (const id of ['AP-02', 'MP-04']) b1.tasks.find((x) => x.id === id).state = 'done'
    writeFileSync(file, JSON.stringify(b1, null, 2) + '\n')
    const second = await until(() => registry(dir)?.notices.find((n) => n.status === 'sent' && n.tasks.includes('AP-03')), 'the waiting card noticed')
    assert.deepEqual(second.tasks, ['AP-03'])
    assert.equal(t.calls().length, 2)
    // Its scope changes before the agent claims it: skipped, nothing ready.
    const b2 = JSON.parse(readFileSync(file, 'utf8'))
    b2.tasks.find((x) => x.id === 'AP-03').desc = 'Something else entirely'
    writeFileSync(file, JSON.stringify(b2, null, 2) + '\n')
    const late = await approvals.cli(['claim', second.id, '--board', file])
    assert.deepEqual([late.code, late.out.ready, late.out.skipped], [0, [], [{ id: 'AP-03', why: 'title or description changed since the approval' }]])
    // A retried run (a lost answer) finds the notices claimed: nothing more is started.
    w.command('open').catch(() => {})
    await sleep(1500)
    assert.equal(t.calls().length, 2)
    assert.ok(registry(dir).notices.every((n) => n.status === 'consumed'))
  } finally { await t.cleanup() }
})

test('two configured boards with the same card ids stay apart: each its own registry and automation; unknown boards and ids are refused', { timeout: 60000 }, async () => {
  const t = setup()
  try {
    const a = t.board('Alpha'), b = t.board('Beta'), other = t.board('Other')
    t.config({ version: 1, boards: [{ board: path.join(a, 'kanvas.json'), automation: AUTOMATION_A }, { board: path.join(b, 'kanvas.json'), automation: AUTOMATION_B }], orcaCli: t.fake, delaySeconds: 6 })
    const w = await worker([a, b, other])
    await approve(w, 1, b, ['LN-03'], (x) => { x.tasks.find((y) => y.id === 'LN-03').state = 'todo'; x.tasks.find((y) => y.id === 'LN-03').deps = [] })
    await approve(w, 2, other, ['LN-03'], (x) => { x.tasks.find((y) => y.id === 'LN-03').state = 'todo'; x.tasks.find((y) => y.id === 'LN-03').deps = [] })
    await until(() => registry(b)?.notices.some((n) => n.status === 'sent'), 'Beta noticed')
    await sleep(300)
    assert.equal(registry(a), null)
    assert.equal(registry(other), null)
    assert.deepEqual(t.calls(), [['automations', 'run', '--id', AUTOMATION_B, '--json']])
    const id = registry(b).notices[0].id
    // Asked about Alpha, a notice of Beta does not exist; a board not in the config is off; junk is junk.
    assert.equal((await approvals.cli(['claim', id, '--board', path.join(a, 'kanvas.json')])).code, 2)
    assert.equal((await approvals.cli(['claim', id, '--board', path.join(other, 'kanvas.json')])).code, 2)
    assert.equal((await approvals.cli(['claim', '../../etc/passwd', '--board', path.join(b, 'kanvas.json')])).code, 2)
    assert.equal((await approvals.cli(['claim', id])).code, 1)
    // The real command line, as an agent runs it.
    const run = (...args) => new Promise((resolve) => execFile(process.execPath, [path.join(here, '..', 'approvals.mjs'), ...args], { env: { ...process.env } }, (err, out) => resolve({ code: err?.code ?? 0, out: JSON.parse(out) })))
    assert.deepEqual(await run('pending', '--board', path.join(b, 'kanvas.json')), { code: 0, out: [id] })
    const first = await run('claim', id, '--board', path.join(b, 'kanvas.json'))
    assert.deepEqual([first.code, first.out.ready], [0, ['LN-03']])
    assert.equal((await run('claim', id, '--board', path.join(b, 'kanvas.json'))).code, 3)
    const status = await run('status')
    assert.equal(status.out.state, 'on')
    assert.equal(status.out.boards.length, 2)
  } finally { await t.cleanup() }
})

test('a run that does not start is kept, shown in the status bar, and retried; paused approvals start nothing', { timeout: 60000 }, async () => {
  const t = setup()
  try {
    const dir = t.board(), file = path.join(dir, 'kanvas.json')
    writeFileSync(path.join(t.bin, 'fail'), '')
    t.config({ version: 1, boards: [{ board: file, automation: AUTOMATION_A }], orcaCli: t.fake, delaySeconds: 6 })
    const w = await worker([dir])
    await approve(w, 0, dir, ['LN-03'], (x) => { x.tasks.find((y) => y.id === 'LN-03').state = 'todo'; x.tasks.find((y) => y.id === 'LN-03').deps = [] })
    const failed = await until(() => registry(dir)?.notices.find((n) => n.status === 'failed'), 'a failed notice')
    assert.equal(failed.error, 'Orca is not running')
    await until(() => /did not start \(Orca is not running\)/.test(w.host.callsOf('statusBar.update').at(-1)?.tooltip ?? ''), 'the warning')
    // The pending notice is already claimable: the agent may pick it up by hand.
    assert.deepEqual((await approvals.cli(['pending', '--board', file])).out, [failed.id])
    rmSync(path.join(t.bin, 'fail'))
    await w.command('open').catch(() => {})
    await until(() => registry(dir)?.notices.find((n) => n.status === 'sent'), 'sent on retry')
    assert.equal(registry(dir).notices.length, 1, 'the same notice, not a new one')
    assert.equal(t.calls().length, 2)
    // Paused: an Approve is not recorded.
    t.config({ version: 1, boards: [{ board: file, automation: AUTOMATION_A }], orcaCli: t.fake, paused: true })
    await approve(w, 0, dir, ['AP-03'])
    assert.equal(registry(dir).approvals.length, 1)
    assert.deepEqual((await approvals.cli(['pending', '--board', file])).out, [])
  } finally { await t.cleanup() }
})

// Without fs.watch (it throws, as with EMFILE once the inotify limits are reached, or fails later): the configured
// board alone is polled, so a dependency finished by the CLI still wakes the waiting approval; stopping ends the poll.
for (const how of ['throws', 'fails later']) {
  test(`no folder watch (${how}): the configured board is polled, a dependency done elsewhere still starts its run`, { timeout: 60000 }, async () => {
    const t = setup(), real = { ...approvals.io }, polls = []
    const emfile = () => Object.assign(new Error('EMFILE: too many open files, watch'), { code: 'EMFILE' })
    approvals.io.watch = () => {
      if (how === 'throws') throw emfile()
      const w = new EventEmitter()
      w.close = () => { w.closed = true }
      setImmediate(() => w.emit('error', emfile()))
      return w
    }
    approvals.io.watchFile = (file, opts, fn) => { polls.push({ file, opts, fn, on: true }); return real.watchFile(file, opts, fn) }
    approvals.io.unwatchFile = (file, fn) => { for (const p of polls) if (p.file === file && p.fn === fn) p.on = false; return real.unwatchFile(file, fn) }
    try {
      const dir = t.board(), file = path.join(dir, 'kanvas.json'), other = t.board('Other')
      t.config({ version: 1, boards: [{ board: file, automation: AUTOMATION_A }], orcaCli: t.fake, delaySeconds: 6 })
      const w = await worker([dir, other])
      // AP-03 waits for AP-02 and MP-04; an edit of a board that is not configured starts no watch and no poll.
      await edit(w, 1, other, (b) => { b.tasks.find((x) => x.id === 'MP-01').title = 'Elsewhere' })
      await approve(w, 0, dir, ['AP-03'])
      await until(() => registry(dir)?.approvals[0]?.status === 'waiting', 'the approval waiting')
      await until(() => polls.length, 'the poll')
      assert.deepEqual(polls.map((p) => [p.file, p.opts.persistent, p.opts.interval]), [[file, false, approvals.POLL_MS]], 'only the configured board, not keeping the process alive')
      assert.equal(w.logs.filter((l) => /cannot be watched \(EMFILE\)/.test(l)).length, 1, 'said once, with the reason')
      assert.equal(t.calls().length, 0)
      // The CLI finishes both dependencies: no editor save, no watch event; the poll wakes it.
      const b = JSON.parse(readFileSync(file, 'utf8'))
      for (const id of ['AP-02', 'MP-04']) b.tasks.find((x) => x.id === id).state = 'done'
      writeFileSync(file, JSON.stringify(b, null, 2) + '\n')
      const sent = await until(() => registry(dir)?.notices.find((n) => n.status === 'sent'), 'the waiting card noticed')
      assert.deepEqual(sent.tasks, ['AP-03'])
      assert.deepEqual(t.calls(), [['automations', 'run', '--id', AUTOMATION_A, '--json']])
      // Approve and Undo within the delay, with only the poll: dropped, nothing more started.
      await approve(w, 0, dir, ['LN-03'], (x) => { x.tasks.find((y) => y.id === 'LN-03').state = 'todo'; x.tasks.find((y) => y.id === 'LN-03').deps = [] })
      await edit(w, 0, dir, (x) => { x.tasks.find((y) => y.id === 'LN-03').state = 'proposed' })
      await sleep(6000 + 2 * approvals.POLL_MS + 500)
      assert.equal(registry(dir).approvals.find((a) => a.task === 'LN-03').status, 'dropped')
      assert.equal(t.calls().length, 1)
      await w.deactivate()
      live.splice(live.indexOf(w), 1)
      assert.deepEqual(polls.map((p) => p.on), [false], 'stopping the worker ends the poll')
    } finally {
      Object.assign(approvals.io, real)
      await t.cleanup()
    }
  })
}

test('the receiver has a path that stays across versions: a copy in the config folder, kept up to date, run through links too', { timeout: 30000 }, async () => {
  const t = setup()
  try {
    const dir = t.board(), installed = path.join(here, '..', 'approvals.mjs'), stable = path.join(t.home, 'approvals.mjs')
    t.config({ version: 1, boards: [{ board: path.join(dir, 'kanvas.json'), automation: AUTOMATION_A }], orcaCli: t.fake })
    // A copy left by an earlier version is replaced when the worker starts, in one step.
    writeFileSync(stable, '// an earlier version\n')
    const w = await worker([dir])
    await until(() => existsSync(stable) && readFileSync(stable).equals(readFileSync(installed)), 'the copy up to date')
    assert.deepEqual(readdirSync(t.home).filter((f) => f.endsWith('.tmp')), [])
    assert.equal((await w.request('approvals.status', {})).receiver, stable)
    // As an agent runs it: the copy, the copy through a linked home folder (/home -> /var/home), the installed file.
    const link = t.home + '-link'
    symlinkSync(t.home, link)
    const run = (file, home = t.home) => new Promise((resolve) => execFile(process.execPath, [file, 'pending', '--board', path.join(dir, 'kanvas.json')], { env: { ...process.env, KANVAS_FOR_ORCA_HOME: home } }, (err, out) => resolve({ code: err?.code ?? 0, out })))
    for (const [file, home] of [[stable, t.home], [path.join(link, 'approvals.mjs'), link], [installed, t.home]]) {
      assert.deepEqual(await run(file, home), { code: 0, out: '[]\n' }, file)
    }
    rmSync(link)
  } finally { await t.cleanup() }
})
