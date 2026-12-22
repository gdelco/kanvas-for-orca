// `orca plugin test .`: the adapted page end to end, isolated. A headless Chromium loads editor/kanvas.html from
// this folder under Orca's frame Content-Security-Policy, its `orca.plugin.request` reaches the real worker
// (mountWorker) on copies of the fictional sample board, and every other request is refused and recorded. Real
// mouse and keyboard input through the DevTools protocol; "agents" write the board file as the Kanvas CLI does.
// KANVAS_UI_SHOTS=<dir> also saves the listing screenshots, 1600x1000, in the dark theme, and the cover's Graph (docs/development.md).
// With KANVAS_PY=<kanvas.py> it also checks that what the page writes is what the Kanvas CLI writes.
// Skipped when Chromium is missing (CHROME=<path> names another one).
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as main from '../worker.mjs'
import { limited } from './limits.mjs'
import { fakeTool, LOGIN, script } from './tools.mjs'
import { limits } from '../models.mjs'
import { cli, io, registryOf } from '../approvals.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)
const SAMPLE = path.join(here, 'fixtures', 'trailhead.json')
const chrome = [process.env.CHROME, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && existsSync(p))
const skip = !chrome
const KANVAS_PY = process.env.KANVAS_PY && existsSync(process.env.KANVAS_PY) ? process.env.KANVAS_PY : null
// Orca 1.4.279's CSP for plugin panels and editors.
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self' data: blob:; worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
const ORIGIN = 'https://kanvas.plugin.invalid/'
const shots = process.env.KANVAS_UI_SHOTS
// Agent approvals: a config home of its own, so these tests never read or write the real one.
process.env.KANVAS_FOR_ORCA_HOME = mkdtempSync(path.join(tmpdir(), 'kanvas-approvals-home-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// An agent's change, written as the Kanvas CLI writes: the whole file replaced at once.
function agent(dir, change) {
  const file = path.join(dir, 'kanvas.json'), b = JSON.parse(readFileSync(file, 'utf8'))
  change(b)
  writeFileSync(`${file}.agent.tmp`, JSON.stringify(b, null, 2) + '\n')
  renameSync(`${file}.agent.tmp`, file)
}
const note = (id, text) => (b) => b.tasks.find((t) => t.id === id).notes = [...(b.tasks.find((t) => t.id === id).notes || []), { at: new Date().toISOString().slice(0, 19) + 'Z', by: 'claude', text }]
// As `kanvas propose GROUP "title"`: the next free id of the group.
const propose = (group, title) => (b) => {
  const n = Math.max(0, ...b.tasks.filter((t) => t.group === group).map((t) => Number(t.id.split('-')[1]))) + 1
  b.tasks.push({ id: `${group}-${String(n).padStart(2, '0')}`, title, state: 'proposed', group, at: new Date().toISOString().slice(0, 19) + 'Z', by: 'claude' })
}

async function browser({ bars = false } = {}) {
  const profile = mkdtempSync(path.join(tmpdir(), 'kanvas-ui-profile-'))
  const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--window-size=1600,1000',
    // Headless Chromium reports a device without hover; Orca's desktop window has a mouse.
    '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4', '--force-device-scale-factor=1', ...(bars ? [] : ['--hide-scrollbars']), '--force-color-profile=srgb', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
  const ws = await new Promise((resolve, reject) => {
    let err = ''
    proc.stderr.on('data', (d) => { err += d; const m = /DevTools listening on (ws:\S+)/.exec(err); if (m) resolve(m[1]) })
    proc.on('exit', () => reject(new Error(`chromium exited: ${err}`)))
  })
  const port = new URL(ws).port
  const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page')
  const sock = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r) => sock.addEventListener('open', r))
  let n = 0
  const pending = new Map(), listeners = []
  sock.addEventListener('message', (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result) }
    else if (m.method) for (const l of listeners) l(m)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++n; pending.set(id, { resolve, reject }); sock.send(JSON.stringify({ id, method, params })) })
  const close = async () => {
    sock.close()
    const exited = new Promise((r) => proc.once('exit', r))
    proc.kill()
    await exited
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
  }
  return { send, on: (f) => listeners.push(f), close }
}

function tools(b) {
  const evaluate = async (expr) => {
    const r = await b.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(`${expr}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`)
    return r.result.value
  }
  const until = async (expr, what, ms = 8000) => {
    const end = Date.now() + ms
    for (;;) {
      const v = await evaluate(expr).catch(() => null)
      if (v) return v
      if (Date.now() > end) throw new Error(`timed out waiting for ${what || expr}; page: ${await evaluate(`location.href + ' | ' + document.querySelectorAll('#cards > *').length + ' | ' + document.body.innerText.slice(0, 300)`).catch((e) => e.message)}`)
      await sleep(100)
    }
  }
  const center = async (sel) => until(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); return r.width ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null })()`, sel)
  const mouse = (type, { x, y }, extra = {}) => b.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra })
  const click = async (sel) => { const p = await center(sel); await mouse('mouseMoved', p, { buttons: 0, button: 'none' }); await mouse('mousePressed', p); await mouse('mouseReleased', p) }
  const drag = async (from, to, steps = 12) => {
    await mouse('mouseMoved', from, { buttons: 0, button: 'none' })
    await mouse('mousePressed', from)
    for (let i = 1; i <= steps; i++) { await mouse('mouseMoved', { x: from.x + (to.x - from.x) * i / steps, y: from.y + (to.y - from.y) * i / steps }); await sleep(16) }
    await sleep(150)
    await mouse('mouseReleased', to)
  }
  const key = async (k, code = k, keyCode = k.toUpperCase().charCodeAt(0)) => {
    await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: keyCode, text: k.length === 1 ? k : undefined })
    await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: keyCode })
  }
  const shot = async (name, clip) => {
    if (!shots) return
    mkdirSync(shots, { recursive: true })
    const { data } = await b.send('Page.captureScreenshot', { format: 'png', clip })
    writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'))
  }
  return { evaluate, until, center, mouse, click, drag, key, shot }
}

/** @type {any} */
let running = null // the worker of the last page opened
// The page as Orca shows it: plugin files under the frame CSP, `orca` defined before any page script, the worker
// behind `orca.plugin.request`, with Orca's limits on every message (limits.mjs). `hold` delays the worker's answers to board reads, to time an agent's write.
// `results` replaces host answers (another workspace list); `launcher` is the document of the editor opened.
async function openPlugin(b, dir, { results = {}, launcher = null, before = null, lose = null } = {}) {
  const host = mockHost({ capabilities: ['workspace:read', 'workspace:write', 'workspace:create', 'agent:read', 'agent:launch', 'storage:own'], results: {
    'workspace.list': { workspaces: [{ id: 'ws1', kind: 'folder', name: 'trailhead', path: dir, branch: null, hostId: 'local' }], truncated: false },
    'workspace.readContext': { workspaceId: 'ws1', branch: '', displayName: 'trailhead', terminals: [] },
    ...results,
  } })
  await running?.deactivate() // one at a time, as in Orca: that of the test before would also serve this one's config
  const worker = running = limited(await mountWorker(main, { host }))
  // `lose(name)` true: that request is lost, as when the worker restarts while it runs; it never gets an answer.
  // `meet(name, input)` runs before a request reaches the worker: it can wait, or throw what Orca would refuse.
  const state = { refused: [], problems: [], writes: [], asked: [], hold: null, meet: null, worker, lose }
  await b.send('Page.enable')
  await b.send('Runtime.enable')
  await b.send('Log.enable')
  await b.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
  await b.send('Runtime.addBinding', { name: 'orcaRequest' })
  await b.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    const waiting = new Map(); let n = 0
    window.__orcaReply = (id, ok, value) => { const p = waiting.get(id); if (!p) return; waiting.delete(id); ok ? p.resolve(value) : p.reject(Object.assign(new Error(value.message), { code: value.code, retryAfterMs: value.retryAfterMs })) }
    const on = []
    window.__orcaPost = (event, payload) => on.filter((x) => x[0] === event).forEach((x) => x[1](payload))
    window.orca = { document: { session: async () => ({ value: new URLSearchParams(location.search).get('l') ?? 'sample fixture launcher', readOnly: false, change() {}, onReplace() { return { dispose() {} } } }) },
      // As Orca's: an abort or the timeout ends the wait for an answer.
      plugin: { request: (name, input, opts = {}) => new Promise((resolve, reject) => {
        const id = ++n, end = (e) => { if (waiting.delete(id)) reject(e) }
        waiting.set(id, { resolve, reject })
        opts.signal?.addEventListener('abort', () => end(new DOMException('aborted', 'AbortError')))
        if (opts.timeoutMs) setTimeout(() => end(Object.assign(new Error('timed out'), { code: 'timeout' })), opts.timeoutMs)
        orcaRequest(JSON.stringify({ id, name, input }))
      }), on: (event, handler) => { on.push([event, handler]); return { dispose() {} } } },
      shell: { openExternal: async (url) => { (window.__opened ||= []).push(url); return { opened: true } } } }
  })()` })
  b.on(async (m) => {
    if (m.method === 'Fetch.requestPaused') {
      const url = m.params.request.url
      const file = url.startsWith(ORIGIN) ? path.join(root, 'editor', new URL(url).pathname.slice(1)) : null
      if (file && file.startsWith(path.join(root, 'editor') + path.sep) && existsSync(file)) {
        const type = file.endsWith('.html') ? 'text/html' : 'text/javascript'
        await b.send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200, body: readFileSync(file).toString('base64'),
          responseHeaders: [{ name: 'Content-Type', value: `${type}; charset=utf-8` }, { name: 'Content-Security-Policy', value: CSP }] })
      } else {
        state.refused.push(url)
        await b.send('Fetch.failRequest', { requestId: m.params.requestId, errorReason: 'BlockedByClient' })
      }
    } else if (m.method === 'Runtime.bindingCalled' && m.params.name === 'orcaRequest') {
      const { id, name, input } = JSON.parse(m.params.payload)
      if (state.lose?.(name)) return
      if (name === 'board.read' && state.hold) await state.hold
      let ok = true, value
      state.asked.push(name)
      try {
        await state.meet?.(name, input)
        value = await worker.request(name, input, { panel: 'board' })
      } catch (e) { ok = false; value = { message: e.message, code: e.code, retryAfterMs: e.retryAfterMs } }
      if (name === 'board.write' && ok) state.writes.push(value.status)
      await b.send('Runtime.evaluate', { expression: `__orcaReply(${id}, ${ok}, ${JSON.stringify(value ?? null)})` })
    } else if (m.method === 'Page.javascriptDialogOpening') {
      // A reload before the page has the answer to its last save: Kanvas asks first, and the page answers nothing until then.
      await b.send('Page.handleJavaScriptDialog', { accept: true })
    } else if (m.method === 'Runtime.exceptionThrown') state.problems.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text)
    else if (m.method === 'Log.entryAdded' && (m.params.entry.level === 'error' || /Content Security Policy/.test(m.params.entry.text))) state.problems.push(m.params.entry.text)
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') state.problems.push(m.params.args.map((a) => a.value ?? a.description).join(' '))
  })
  await before?.(worker)
  await b.send('Page.navigate', { url: `${ORIGIN}kanvas.html${launcher ? `?l=${encodeURIComponent(launcher)}` : ''}` })
  return state
}

const board = (dir) => JSON.parse(readFileSync(path.join(dir, 'kanvas.json'), 'utf8'))
const task = (dir, id) => board(dir).tasks.find((t) => t.id === id)

test('Kanvas in the Orca editor frame: Graph, Board, bell, zoom, drag, edit, create, dependencies, agents, conflicts, reopen', { skip, timeout: 180000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-ui-'))
  writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(dir, 'kanvas.kanvas'), 'sample fixture launcher')
  const b = await browser()
  try {
    const t = tools(b), state = await openPlugin(b, dir)
    // Opens straight on the canvas, in the Graph view, with every task of the board.
    await t.until(`document.querySelectorAll('#cards .card').length > 5`, 'cards in the graph')
    assert.equal(await t.evaluate(`document.getElementById('welcome').hidden`), true)
    assert.equal(await t.evaluate(`document.getElementById('graph-view').hidden`), false)
    await t.until(`document.querySelector('#sync .label').textContent === 'Live'`, 'sync Live')
    // Kanvas's own notifications (the bell): what waits for the human on this board, as in the original.
    await t.until(`!document.getElementById('inbox').hidden && document.querySelector('#inbox b')?.textContent === '2'`, 'bell with 2 waiting')
    assert.match(await t.evaluate(`document.getElementById('inbox').dataset.tip`), /1 agent waits for your reply, 1 task to review/)
    await sleep(600)
    await t.click('#inbox')
    await t.until(`document.querySelectorAll('.inbox-pop .ib-row').length === 2`, 'bell lists the question and the review')
    const rows = await t.evaluate(`[...document.querySelectorAll('.inbox-pop .ib-row .cid')].map((x) => x.textContent)`)
    assert.deepEqual(rows, ['MP-04', 'AP-02'])
    await t.click('.inbox-pop .ib-row:last-child')
    await t.until(`document.querySelector('#panel .p-title')?.value === 'Turn-by-turn trail guidance'`, 'the bell opens the task')
    await t.key('Escape', 'Escape', 27)
    await t.until(`document.getElementById('panel').hidden`, 'panel closed')

    // Zoom with the buttons and the wheel, and pan by dragging the empty canvas.
    const pct = () => t.evaluate(`document.getElementById('zoom-pct').textContent`)
    const before = await pct()
    await t.click('#zoom-in')
    await t.until(`document.getElementById('zoom-pct').textContent !== ${JSON.stringify(before)}`, 'zoom in')
    const zoomed = await pct()
    const vp = await t.center('#viewport')
    await b.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: vp.x, y: vp.y, deltaX: 0, deltaY: 300, modifiers: 2 })
    await t.until(`document.getElementById('zoom-pct').textContent !== ${JSON.stringify(zoomed)}`, 'ctrl+wheel zoom')
    await t.click('#zoom-fit')
    await sleep(500)
    const world = () => t.evaluate(`document.getElementById('world').style.transform`)
    const w0 = await world()
    const corner = await t.evaluate(`(() => { const r = document.getElementById('viewport').getBoundingClientRect(); return { x: r.right - 30, y: r.bottom - 80 } })()`)
    await t.drag(corner, { x: corner.x - 120, y: corner.y - 60 })
    assert.notEqual(await world(), w0, 'panning moves the canvas')
    await t.click('#zoom-fit')
    await sleep(500)

    // A dependency drawn from a card's outgoing handle onto another card.
    const handle = async (id) => {
      await t.mouse('mouseMoved', await t.center(`#cards .card[data-id="${id}"]`), { buttons: 0, button: 'none' })
      return t.center(`#cards .card[data-id="${id}"] .handle.out`)
    }
    await t.drag(await handle('MP-04'), await t.center('#cards .card[data-id="BT-02"]'))
    await t.until(`document.querySelector('#toasts').textContent.includes('BT-02 now depends on MP-04')`, 'dependency toast')
    await t.until(`true`)
    for (let i = 0; i < 40 && !task(dir, 'BT-02').deps.includes('MP-04'); i++) await sleep(100)
    assert.deepEqual(task(dir, 'BT-02').deps, ['BT-01', 'MP-04'])
    // A cycle is refused and nothing is written.
    const text = readFileSync(path.join(dir, 'kanvas.json'), 'utf8')
    await t.drag(await handle('LN-03'), await t.center('#cards .card[data-id="AP-02"]'))
    await t.until(`/cycle/.test(document.querySelector('#toasts').textContent)`, 'cycle refused')
    await sleep(300)
    assert.equal(readFileSync(path.join(dir, 'kanvas.json'), 'utf8'), text)

    // Board view: a real pointer drag of a card into another column changes its state on disk.
    await t.key('b', 'KeyB')
    await t.until(`!document.getElementById('board-view').hidden && document.querySelectorAll('#kanban .kcard').length > 5`, 'board view')
    await sleep(400)
    await t.drag(await t.center('#kanban .kcard[data-id="BT-01"]'), await t.center('#kanban .col[data-state="review"] .col-body'), 20)
    for (let i = 0; i < 40 && task(dir, 'BT-01').state !== 'review'; i++) await sleep(100)
    assert.equal(task(dir, 'BT-01').state, 'review')

    // Edit a title in the panel, and create a task with the New task dialog.
    await t.click('#kanban .kcard[data-id="LN-01"]')
    await t.until(`document.querySelector('#panel .p-title')`, 'task panel')
    await t.evaluate(`(() => { const el = document.querySelector('#panel .p-title'); el.focus(); el.select(); })()`)
    await b.send('Input.insertText', { text: 'Find four hiking clubs for the beta' })
    await t.key('Enter', 'Enter', 13)
    for (let i = 0; i < 40 && task(dir, 'LN-01').title !== 'Find four hiking clubs for the beta'; i++) await sleep(100)
    assert.equal(task(dir, 'LN-01').title, 'Find four hiking clubs for the beta')
    await t.key('Escape', 'Escape', 27)
    await t.click('#new-task')
    await t.until(`document.querySelector('dialog[open] input[name=title]')`, 'new task dialog')
    await t.evaluate(`document.querySelector('dialog[open] input[name=title]').focus()`)
    await b.send('Input.insertText', { text: 'Check the offline maps' })
    await t.evaluate(`[...document.querySelectorAll('dialog[open] button')].find((x) => x.textContent.includes('Create task')).click()`)
    for (let i = 0; i < 40 && !board(dir).tasks.some((x) => x.title === 'Check the offline maps'); i++) await sleep(100)
    const created = board(dir).tasks.find((x) => x.title === 'Check the offline maps')
    assert.ok(created, 'the new task is in kanvas.json')

    // An agent's change through the CLI shows up by itself.
    agent(dir, note('MP-04', 'closures entered for the pilot regions'))
    agent(dir, (b) => { b.tasks.find((x) => x.id === 'MP-04').state = 'done' })
    assert.equal(task(dir, 'MP-04').state, 'done')
    await t.until(`document.querySelector('#kanban .col[data-state="done"] .kcard[data-id="MP-04"]')`, 'CLI change appears', 5000)
    // The bell follows the board: MP-04's question is gone, BT-01 (dragged to review) waits for review.
    await t.until(`document.querySelector('#inbox b')?.textContent === '2' && /2 tasks to review/.test(document.getElementById('inbox').dataset.tip)`, 'bell updated after the CLI change')

    // Conflict: the page edits while an agent has written since its last read. The save meets the agent's
    // version (409), replays the change on it, and both survive.
    let release
    state.hold = new Promise((r) => { release = r })
    await sleep(1200)
    agent(dir, propose('LN', 'Printed trail cards'))
    await t.click('#kanban .kcard[data-id="BT-02"]')
    await t.until(`document.querySelector('#panel .p-title')`, 'panel for BT-02')
    await t.evaluate(`(() => { const el = document.querySelector('#panel .p-title'); el.focus(); el.select(); })()`)
    await b.send('Input.insertText', { text: 'Compare with a printed map' })
    await t.key('Enter', 'Enter', 13)
    for (let i = 0; i < 50 && task(dir, 'BT-02').title !== 'Compare with a printed map'; i++) await sleep(100)
    release()
    state.hold = null
    for (let i = 0; i < 50 && task(dir, 'BT-02').title !== 'Compare with a printed map'; i++) await sleep(100)
    assert.ok(state.writes.includes(409), `a conflict was met: ${state.writes}`)
    assert.equal(task(dir, 'BT-02').title, 'Compare with a printed map')
    assert.ok(board(dir).tasks.some((x) => x.title === 'Printed trail cards'), 'the agent proposal survives')
    await t.until(`document.querySelector('#kanban .kcard') && [...document.querySelectorAll('#kanban .kcard .card-title')].some((x) => x.textContent === 'Printed trail cards')`, 'agent proposal shown')

    // What the page wrote is what kanvas.py writes, and the CLI finds the board sound.
    const written = readFileSync(path.join(dir, 'kanvas.json'), 'utf8')
    if (KANVAS_PY) {
      const redumped = execFileSync('python3', ['-I', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); import kanvas; sys.stdout.write(kanvas.dumps(kanvas.load_board(sys.argv[2])))', path.dirname(KANVAS_PY), path.join(dir, 'kanvas.json')], { encoding: 'utf8' })
      assert.equal(written, redumped)
      assert.match(execFileSync('python3', ['-I', KANVAS_PY, 'check'], { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }), /^OK/)
    }

    // Closing and opening again shows what is on disk.
    await b.send('Page.reload')
    await t.until(`[...document.querySelectorAll('.card-title')].some((x) => x.textContent === 'Printed trail cards') && [...document.querySelectorAll('.card-title')].some((x) => x.textContent === 'Check the offline maps')`, 'reopened with the new tasks')

    // Links leave through Orca's openExternal; nothing reached the network; no page errors.
    assert.deepEqual(state.refused, [])
    assert.deepEqual(state.problems, [])
  } finally {
    await b.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// Agent approvals in the page (approvals.test.mjs has the rest): the Approve button, its Undo, "Approve all" and a
// drag, with real input; only the explicit approvals reach the registry, and only a ready one starts the automation
// that the local config names (here a stand-in `orca` that records its arguments).
test('Approve in the editor: only explicit approvals are announced, an undone one is not, a waiting one waits', { skip, timeout: 120000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-ui-approve-'))
  writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(dir, 'kanvas.kanvas'), 'sample fixture launcher')
  const bin = mkdtempSync(path.join(tmpdir(), 'kanvas-fake-orca-'))
  writeFileSync(path.join(bin, 'orca'), `#!/bin/sh\nprintf '%s\\0' "$@" >> "$(dirname "$0")/calls"\nprintf '\\n' >> "$(dirname "$0")/calls"\necho '{"ok":true,"result":{"run":{"id":"r1","status":"dispatching"},"runId":"r1"}}'\n`)
  chmodSync(path.join(bin, 'orca'), 0o755)
  const AUTOMATION = '11111111-2222-4333-8444-555555555555'
  const config = path.join(process.env.KANVAS_FOR_ORCA_HOME, 'approvals.json')
  writeFileSync(config, JSON.stringify({ version: 1, boards: [{ board: path.join(dir, 'kanvas.json'), automation: AUTOMATION }], orcaCli: path.join(bin, 'orca'), delaySeconds: 6 }))
  const reg = () => existsSync(registryOf(path.join(dir, 'kanvas.json'))) ? JSON.parse(readFileSync(registryOf(path.join(dir, 'kanvas.json')), 'utf8')) : null
  const calls = () => existsSync(path.join(bin, 'calls')) ? readFileSync(path.join(bin, 'calls'), 'utf8').split('\0\n').filter(Boolean).map((l) => l.split('\0')).filter((a) => a[1] !== 'show') : [] // not the question of whose bot it is
  const b = await browser()
  try {
    const t = tools(b), state = await openPlugin(b, dir)
    agent(dir, propose('LN', 'Printed trail cards'))
    await t.until(`document.querySelectorAll('#cards .card').length > 5`, 'cards')
    await t.key('b', 'KeyB')
    await t.until(`document.querySelector('#kanban .kcard[data-id="LN-04"]')`, 'board view with the agent proposal')
    await sleep(400)
    // A drag of a proposal to To do changes its state, as in the original, but is no Approve: nothing recorded.
    await t.drag(await t.center('#kanban .kcard[data-id="LN-03"]'), await t.center('#kanban .col[data-state="todo"] .col-body'), 20)
    for (let i = 0; i < 40 && task(dir, 'LN-03').state !== 'todo'; i++) await sleep(100)
    assert.equal(task(dir, 'LN-03').state, 'todo')
    // The Approve button of the panel; then its toast's Undo, within the toast's 5 s.
    await t.click('#kanban .kcard[data-id="AP-03"]')
    await t.until(`[...document.querySelectorAll('#panel .now-actions button')].find((x) => x.textContent === 'Approve')`, 'Approve in the panel')
    await t.evaluate(`[...document.querySelectorAll('#panel .now-actions button')].find((x) => x.textContent === 'Approve').click()`)
    await t.until(`document.querySelector('#toasts').textContent.includes('Approved AP-03')`, 'approved toast')
    for (let i = 0; i < 40 && !reg(); i++) await sleep(100)
    assert.deepEqual(reg().approvals.map((a) => [a.task, a.status, typeof a.editor]), [['AP-03', 'pending', 'string']])
    await t.evaluate(`[...document.querySelectorAll('#toasts button')].find((x) => x.textContent === 'Undo').click()`)
    for (let i = 0; i < 40 && task(dir, 'AP-03').state !== 'proposed'; i++) await sleep(100)
    assert.equal(task(dir, 'AP-03').state, 'proposed')
    await t.until(`document.querySelector('#toasts').textContent.includes('Undid')`, 'undo toast')
    await t.key('Escape', 'Escape', 27)
    // "Approve all" in the Proposed column: AP-03 again (it waits for AP-02 and MP-04) and LN-04 (ready).
    await t.until(`[...document.querySelectorAll('#kanban .col[data-state="proposed"] button')].find((x) => x.textContent.includes('Approve all'))`, 'Approve all')
    await t.evaluate(`[...document.querySelectorAll('#kanban .col[data-state="proposed"] button')].find((x) => x.textContent.includes('Approve all')).click()`)
    for (let i = 0; i < 150 && calls().length < 1; i++) await sleep(100)
    await sleep(500)
    const r = reg()
    assert.deepEqual(r.approvals.map((a) => [a.task, a.status]), [['AP-03', 'dropped'], ['AP-03', 'waiting'], ['LN-04', 'noticed']])
    assert.equal(r.approvals[0].reason, 'undone: back in Proposed')
    assert.deepEqual(r.approvals[1].waitingOn, ['AP-02', 'MP-04'])
    assert.deepEqual(calls().map((a) => a.slice(0, 2)), [['automations', 'run']])
    const args = calls()[0]
    assert.deepEqual(args, ['automations', 'run', '--id', AUTOMATION, '--json'])
    assert.deepEqual(readdirSync(dir).sort(), ['kanvas.json', 'kanvas.kanvas'], 'nothing written in the project but the board')
    assert.deepEqual(r.notices.map((n) => [n.tasks, n.status, n.run]), [[['LN-04'], 'sent', 'r1']])
    assert.deepEqual(state.refused, [])
    assert.deepEqual(state.problems, [])
  } finally {
    await b.close()
    rmSync(config, { force: true })
    rmSync(dir, { recursive: true, force: true })
    rmSync(bin, { recursive: true, force: true })
  }
})

// Board selector. Fictional boards in a home of their own (so folders show as ~/projects/...): "Trailhead" and
// "Wildflower survey" are both the sample board (the same task ids); "website" is a folder without a board; two copies
// with one launcher and a hidden project's board are never offered. Each board opens in its own tab: here a new
// document in the same page, as Orca loads a new tab's frame, with the same worker.
test('board selector: from a chat, again in the open tab, A to B to A, unsaved text, same ids, errors, New board', { skip, timeout: 180000 }, async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'kanvas-sel-home-')), realHome = process.env.HOME
  process.env.HOME = home
  const fixture = (name, title, launcher) => {
    const dir = path.join(home, 'projects', name)
    mkdirSync(dir, { recursive: true })
    const sample = JSON.parse(readFileSync(SAMPLE, 'utf8'))
    sample.title = title
    writeFileSync(path.join(dir, 'kanvas.json'), JSON.stringify(sample, null, 2) + '\n')
    if (launcher) writeFileSync(path.join(dir, 'kanvas.kanvas'), launcher)
    return dir
  }
  const A = fixture('trailhead', 'Trailhead', 'trailhead launcher'), B = fixture('wildflowers', 'Wildflower survey', 'wildflowers launcher')
  const qa = fixture('hidden', 'Hidden', 'hidden launcher')
  const free = path.join(home, 'projects', 'website')
  mkdirSync(free)
  const row = (id, dir, more = {}) => ({ id, kind: 'folder', name: id, path: dir, branch: null, hostId: 'local', ...more })
  const results = {
    'workspace.list': { workspaces: [row('trail', A, { name: 'trailhead' }), row('wild', B, { name: 'wildflowers' }), row('qa', qa, { projectId: 'qa' }), row('web', free, { name: 'website' })], truncated: false },
    'project.list': { projects: [{ id: 'qa', name: 'hidden', kind: 'folder', hostId: 'local', path: qa, hidden: true }], truncated: false },
    // A bot's chat: no workspace focused.
    'workspace.readContext': null,
    'workspace.open': { opened: true },
    'editor.open': { opened: true },
    'statusBar.update': { ok: true },
  }
  const fileA = () => readFileSync(path.join(A, 'kanvas.json'), 'utf8')
  // Agent approvals are on for Trailhead only (with an orca CLI that does not exist).
  const config = path.join(process.env.KANVAS_FOR_ORCA_HOME, 'approvals.json')
  writeFileSync(config, JSON.stringify({ version: 1, boards: [{ board: path.join(A, 'kanvas.json'), automation: '11111111-2222-4333-8444-555555555555' }], orcaCli: '/nonexistent/orca' }))
  const b = await browser()
  try {
    const t = tools(b)
    // The status bar item, clicked in a chat: it opens the first board in its tab, its selector open.
    const state = await openPlugin(b, A, { results, launcher: 'trailhead launcher', before: (w) => w.command('open') })
    const w = state.worker
    const opened = () => w.host.callsOf('editor.open').map((x) => x.workspaceId)
    const deliver = async () => { for (const p of w.posts.splice(0)) await t.evaluate(`__orcaPost(${JSON.stringify(p.event)}, ${JSON.stringify(p.payload)})`) }
    w.posts.splice(0) // posted before this tab existed: the tab finds the selector waiting instead
    assert.deepEqual(opened(), ['trail'])
    const menu = `document.querySelector('.ctx-menu')`
    // The title's own menu, as a person opens it. A press within 400 ms of its menu closing is the press that closed it.
    const openMenu = async () => { await sleep(450); await t.click('.board-title'); await t.until(menu, 'menu from the title') }
    const items = `[...document.querySelectorAll('.ctx-menu :is(button, a)')].map((x) => x.querySelector('.lbl').innerText.replace(/\\s+/g, ' ').trim())`
    await t.until(`${menu} && document.querySelectorAll('.ctx-menu [role=menuitemradio]').length === 2`, 'selector open by itself')
    assert.equal(await t.evaluate(`document.querySelector('.board-title').innerText.trim()`), 'Trailhead')
    assert.equal(await t.evaluate(`document.querySelector('.ctx-head').textContent`), 'Open boards')
    const listed = await t.evaluate(items)
    assert.match(listed[0], /^Trailhead ?trailhead · ~\/projects\/trailhead$/)
    assert.match(listed[1], /^Wildflower survey ?wildflowers · ~\/projects\/wildflowers$/)
    assert.deepEqual(listed.slice(2, 3), ['New board…'])
    assert.ok(!listed.some((x) => /Hidden/.test(x)), 'the hidden board is not offered')
    // Keyboard: the current board has the focus; arrows move, Escape closes and gives the focus back to the title.
    assert.equal(await t.evaluate(`document.activeElement.getAttribute('aria-checked')`), 'true')
    await sleep(300)
    await t.key('ArrowDown', 'ArrowDown', 40)
    assert.match(await t.evaluate(`document.activeElement.innerText`), /^Wildflower survey/)
    await t.key('Escape', 'Escape', 27)
    await t.until(`!${menu} && document.activeElement.matches('.board-title')`, 'Escape closes the selector')

    // The item clicked again, the tab already open: Orca focuses it and the worker's post opens the selector, also
    // when the post arrives a moment before Orca shows the tab.
    await t.evaluate(`(() => { window.__vis = 'hidden'; Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis }) })()`)
    await w.command('open')
    assert.deepEqual(opened(), ['trail', 'trail'])
    await deliver()
    await sleep(400)
    assert.equal(await t.evaluate(menu), null, 'not over a hidden tab')
    await t.evaluate(`window.__vis = 'visible'`)
    await t.until(`${menu}`, 'selector opened again in the same tab once it shows')
    await t.key('Escape', 'Escape', 27)

    // Unsaved text in a note of A, then B chosen: B opens in its own tab; A keeps its page, its draft and its file.
    await t.evaluate(`window.__sameDocument = true`)
    await t.click('#cards .card[data-id="MP-04"]')
    await t.until(`document.querySelector('#panel textarea[aria-label="New note"]')`, 'note field')
    await t.evaluate(`document.querySelector('#panel textarea[aria-label="New note"]').focus()`)
    await b.send('Input.insertText', { text: 'unsaved draft' })
    const before = fileA()
    await openMenu()
    await t.click('.ctx-menu a:not([aria-checked=true])')
    for (let i = 0; i < 40 && opened().length < 3; i++) await sleep(50)
    assert.deepEqual(opened(), ['trail', 'trail', 'wild'])
    assert.equal(await t.evaluate(`window.__sameDocument === true && document.querySelector('#panel textarea[aria-label="New note"]').value`), 'unsaved draft')
    assert.equal(fileA(), before)
    // Quick changes: the menu three times in a row, and the Shift+→ shortcut; each opens Wildflower survey, nothing else moves.
    await t.evaluate(`document.activeElement.blur()`)
    for (let i = 0; i < 3; i++) { await openMenu(); await t.click('.ctx-menu a:not([aria-checked=true])') }
    await t.click('#viewport')
    await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, modifiers: 8 })
    await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, modifiers: 8 })
    for (let i = 0; i < 40 && opened().length < 7; i++) await sleep(50)
    assert.deepEqual(opened().slice(3), ['wild', 'wild', 'wild', 'wild'])
    assert.equal(fileA(), before)

    // B's tab: its own board, the same task ids, its own writes. A is untouched. (Here B replaces A's document, so
    // A's page asks first, for the unsaved note; in Orca A keeps its own tab and nothing asks.)
    const asked = []
    b.on((m) => { if (m.method === 'Page.javascriptDialogOpening') asked.push(m.params.type) })
    await b.send('Page.navigate', { url: `${ORIGIN}kanvas.html?l=${encodeURIComponent('wildflowers launcher')}` })
    assert.deepEqual(asked, ['beforeunload'])
    await t.until(`document.querySelector('.board-title')?.innerText.trim() === 'Wildflower survey' && document.querySelector('#cards .card[data-id="MP-04"]')`, 'Wildflower survey in its tab')
    await t.until(`document.querySelector('#sync .label').textContent === 'Live'`, 'Wildflower survey live')
    assert.equal(await t.evaluate(`document.querySelector('.ctx-menu')`), null, 'a tab opened from the selector opens without it')
    await t.click('#cards .card[data-id="MP-04"]')
    await t.until(`document.querySelector('#panel .p-title')`, 'panel in Wildflower survey')
    await t.evaluate(`(() => { const el = document.querySelector('#panel .p-title'); el.focus(); el.select(); })()`)
    await b.send('Input.insertText', { text: 'Only in Wildflower survey' })
    await t.key('Enter', 'Enter', 13)
    for (let i = 0; i < 40 && task(B, 'MP-04').title !== 'Only in Wildflower survey'; i++) await sleep(100)
    assert.equal(task(B, 'MP-04').title, 'Only in Wildflower survey')
    assert.notEqual(task(A, 'MP-04').title, 'Only in Wildflower survey')
    assert.equal(fileA(), before)
    // An explicit Approve in Wildflower survey (approvals off there), the same id as a proposal of Trailhead (approvals on):
    // Wildflower survey changes; Trailhead, its registry and its automation hear nothing.
    await t.key('Escape', 'Escape', 27)
    await sleep(300)
    await t.click('#cards .card[data-id="AP-03"]')
    await t.until(`document.querySelector('#panel .p-title')?.value === 'Detour around closed trails'`, 'AP-03 in the panel of Wildflower survey')
    await t.until(`[...document.querySelectorAll('#panel .now-actions button')].find((x) => x.textContent === 'Approve')`, 'Approve in Wildflower survey')
    await t.evaluate(`[...document.querySelectorAll('#panel .now-actions button')].find((x) => x.textContent === 'Approve').click()`)
    for (let i = 0; i < 40 && task(B, 'AP-03').state !== 'todo'; i++) await sleep(100)
    assert.equal(task(B, 'AP-03').state, 'todo')
    await sleep(800)
    assert.equal(task(A, 'AP-03').state, 'proposed')
    assert.equal(existsSync(registryOf(path.join(A, 'kanvas.json'))), false)
    assert.match(w.logs.join('\n'), /approved AP-03: agent approvals are off for this board/)
    assert.equal(fileA(), before)
    await t.key('Escape', 'Escape', 27)
    // B to A again.
    await openMenu()
    assert.equal(await t.evaluate(`document.querySelector('.ctx-menu [aria-checked=true] .lbl').firstChild.textContent`), 'Wildflower survey')
    await t.click('.ctx-menu a:not([aria-checked=true])')
    for (let i = 0; i < 40 && opened().at(-1) !== 'trail'; i++) await sleep(50)
    assert.equal(opened().at(-1), 'trail')

    // A board gone meanwhile: nothing opens, the page says why.
    const n = opened().length
    await openMenu()
    rmSync(path.join(A, 'kanvas.kanvas'))
    await t.click('.ctx-menu a:not([aria-checked=true])')
    await t.until(`/Could not open Trailhead: That board is no longer one of the Kanvas boards in Orca/.test(document.querySelector('#toasts').textContent)`, 'error toast')
    assert.equal(opened().length, n)
    writeFileSync(path.join(A, 'kanvas.kanvas'), 'trailhead launcher')

    // New board: Escape leaves everything as it was; then a name, the one free folder, an explicit confirmation.
    const dialog = `document.querySelector('dialog[open]')`
    await openMenu()
    await t.evaluate(`[...document.querySelectorAll('.ctx-menu button')].find((x) => x.innerText.includes('New board')).click()`)
    await t.until(`${dialog}?.querySelector('select[name=dest]')`, 'create dialog')
    assert.deepEqual(await t.evaluate(`[...document.querySelectorAll('dialog[open] option')].map((o) => o.textContent)`), ['website · ~/projects/website'])
    assert.match(await t.evaluate(`${dialog}.innerText`), /Kanvas will create kanvas\.json and kanvas\.kanvas in ~\/projects\/website\. No file is overwritten/)
    await t.key('Escape', 'Escape', 27)
    await t.until(`!${dialog}`, 'dialog closed by Escape')
    assert.deepEqual(readdirSync(free), [])
    await openMenu()
    await t.evaluate(`[...document.querySelectorAll('.ctx-menu button')].find((x) => x.innerText.includes('New board')).click()`)
    await t.until(`document.activeElement?.matches('dialog[open] input[name=title]')`, 'the name field has the focus')
    await b.send('Input.insertText', { text: 'Website relaunch' })
    await sleep(200)
    await t.evaluate(`[...document.querySelectorAll('dialog[open] button')].find((x) => x.textContent === 'Create board').click()`)
    for (let i = 0; i < 40 && readdirSync(free).length < 2; i++) await sleep(100)
    assert.deepEqual(readdirSync(free).sort(), ['kanvas.json', 'kanvas.kanvas'])
    for (let i = 0; i < 40 && opened().at(-1) !== 'web'; i++) await sleep(50)
    assert.equal(opened().at(-1), 'web')
    // The new board in its tab: it opens, it is offered, and an edit there reaches its file and the CLI.
    await b.send('Page.navigate', { url: `${ORIGIN}kanvas.html?l=${encodeURIComponent(readFileSync(path.join(free, 'kanvas.kanvas'), 'utf8'))}` })
    await t.until(`document.querySelector('.board-title')?.innerText.trim() === 'Website relaunch'`, 'the new board opens')
    await t.until(`document.querySelector('#sync .label').textContent === 'Live'`, 'new board live')
    await t.click('#new-task')
    await t.until(`document.querySelector('dialog[open] input[name=title]')`, 'new task dialog')
    await t.evaluate(`document.querySelector('dialog[open] input[name=title]').focus()`)
    await b.send('Input.insertText', { text: 'New home page' })
    await t.evaluate(`[...document.querySelectorAll('dialog[open] button')].find((x) => x.textContent.includes('Create task')).click()`)
    for (let i = 0; i < 40 && !board(free).tasks.length; i++) await sleep(100)
    assert.equal(board(free).tasks[0].title, 'New home page')
    if (KANVAS_PY) assert.match(execFileSync('python3', ['-I', KANVAS_PY, 'status'], { cwd: free, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }), /New home page/)
    await sleep(450)
    await t.click('.board-title')
    await t.until(`document.querySelectorAll('.ctx-menu [role=menuitemradio]').length === 3`, 'three boards offered')

    assert.deepEqual(state.refused, [])
    assert.deepEqual(state.problems, [])
  } finally {
    await b.close()
    rmSync(config, { force: true })
    process.env.HOME = realHome
    rmSync(home, { recursive: true, force: true })
  }
})

// A tab of one board copied in two worktrees, reloaded while another workspace has the focus: it cannot tell which
// copy is its own, so it waits until it is shown (Orca shows it with its workspace focused) and opens that copy.
test('a hidden tab of a board copied in two worktrees waits to be shown, then opens its own copy', { skip, timeout: 60000 }, async () => {
  const copy = (title) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-copy-'))
    writeFileSync(path.join(dir, 'kanvas.json'), JSON.stringify({ ...JSON.parse(readFileSync(SAMPLE, 'utf8')), title }, null, 2) + '\n')
    writeFileSync(path.join(dir, 'kanvas.kanvas'), 'copied launcher')
    return dir
  }
  const X = copy('Copy A'), Y = copy('Copy B')
  let focus = 'elsewhere'
  const row = (id, dir) => ({ id, kind: 'worktree', projectId: 'p', name: id, path: dir, branch: id, hostId: 'local' })
  const results = {
    'workspace.list': { workspaces: [row('x', X), row('y', Y)], truncated: false },
    'workspace.readContext': () => ({ workspaceId: focus, branch: '', displayName: focus, terminals: [] }),
  }
  const b = await browser()
  try {
    const t = tools(b)
    await b.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__vis = 'hidden'; Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis })` })
    const state = await openPlugin(b, X, { results, launcher: 'copied launcher' })
    // Longer than the retries a shown tab makes before it gives up.
    await sleep(6500)
    assert.equal(await t.evaluate(`document.querySelectorAll('#cards .card').length`), 0)
    focus = 'y'
    await t.evaluate(`window.__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange'))`)
    await t.until(`document.querySelector('.board-title')?.innerText.trim() === 'Copy B'`, 'its own copy once shown')
    assert.deepEqual(state.problems, [])
  } finally {
    await b.close()
    for (const d of [X, Y]) rmSync(d, { recursive: true, force: true })
  }
})

// Orca restarts the plugin's worker when it loads or updates the plugin: a request that was running then gets no
// answer. A tab opening at that moment shows why, and opens the board by itself once the worker answers, or at once
// with Open Kanvas or Try again; a tab with its board open rides it out with its unsaved text.
test('a tab whose first read is lost while the plugin restarts recovers by itself, with Open Kanvas or Try again; an open tab keeps its draft', { skip, timeout: 120000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-lost-'))
  writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(dir, 'kanvas.kanvas'), 'sample fixture launcher')
  let losing = 1
  const b = await browser()
  try {
    const t = tools(b)
    await b.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__vis = sessionStorage.vis || 'visible'; Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis })` })
    const state = await openPlugin(b, dir, { lose: (name) => name === 'board.read' && losing-- > 0, results: { 'workspace.open': { opened: true }, 'editor.open': { opened: true }, 'statusBar.update': { ok: true } } })
    const failed = `!document.getElementById('welcome').hidden && document.querySelector('.welcome-card [role=status]')?.textContent.includes('did not answer while this tab opened')`
    const board = `document.querySelectorAll('#cards .card').length > 5 && document.getElementById('welcome').hidden`
    // 1. The first read never answers: after the page's 10 s the tab says what happened, then the board comes by itself.
    await t.until(failed, 'the reason, after the lost read', 15000)
    assert.equal(await t.evaluate(`document.querySelector('.welcome-card button').textContent`), 'Try again')
    await t.until(board, 'the board, by itself', 8000)
    // 2. Hidden (another tab shown), so no try comes by itself: Open Kanvas brings it.
    await t.evaluate(`sessionStorage.vis = 'hidden'`)
    losing = 1
    await b.send('Page.reload')
    await t.until(failed, 'the reason again', 15000)
    await sleep(4000)
    assert.equal(await t.evaluate(board), false, 'a hidden tab waits')
    await state.worker.command('open')
    for (const p of state.worker.posts.splice(0)) await t.evaluate(`__orcaPost(${JSON.stringify(p.event)}, ${JSON.stringify(p.payload)})`)
    await t.until(board, 'the board, with Open Kanvas', 3000)
    // 3. The same, with the Try again button.
    losing = 1
    await b.send('Page.reload')
    await t.until(failed, 'the reason once more', 15000)
    await t.click('.welcome-card button')
    await t.until(board, 'the board, with Try again', 3000)
    // 4. A tab with its board open: a lost read (the worker restarting) shows it lost sync, then it syncs again, and
    // a note being written stays as it is.
    await t.evaluate(`sessionStorage.vis = 'visible'; window.__vis = 'visible'`)
    await t.until(`document.querySelector('#sync .label').textContent === 'Live'`, 'sync Live')
    await t.click('#cards .card[data-id="MP-04"]')
    await t.until(`document.querySelector('#panel textarea[aria-label="New note"]')`, 'note field')
    await t.evaluate(`document.querySelector('#panel textarea[aria-label="New note"]').focus()`)
    await b.send('Input.insertText', { text: 'unsaved draft' })
    losing = 1
    await t.until(`document.querySelector('#sync .label').textContent !== 'Live'`, 'sync lost', 15000)
    await t.until(`document.querySelector('#sync .label').textContent === 'Live'`, 'sync Live again', 5000)
    assert.equal(await t.evaluate(`document.querySelector('#panel textarea[aria-label="New note"]').value`), 'unsaved draft')
    assert.deepEqual(state.problems.filter((p) => !/no board from the page or server/.test(p)), [])
  } finally {
    await b.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a tab opened while the worker does not answer finds its board once it does, and Approve saves', { skip, timeout: 150000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-down-'))
  writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(dir, 'kanvas.kanvas'), 'sample fixture launcher')
  const listed = { workspaces: [{ id: 'ws1', kind: 'folder', name: 'trailhead', path: dir, branch: null, hostId: 'local' }], truncated: false }
  let down = true, empty = false
  const b = await browser()
  try {
    const t = tools(b)
    const state = await openPlugin(b, dir, { lose: () => down, results: { 'workspace.list': () => (empty ? { workspaces: [], truncated: false } : listed) } })
    const failed = `!document.getElementById('welcome').hidden && !!document.querySelector('.welcome-card button')`
    // In Graph, or in Board: the page remembers the view across the reload below.
    const board = `document.querySelectorAll('#cards .card, #kanban .kcard').length > 5 && document.getElementById('welcome').hidden`
    // 1. Not one answer, not even where the board is: the tab says why, then opens the board once the worker answers.
    await t.until(failed, 'the reason, with no answer', 30000)
    down = false
    await t.until(board, 'the board once the worker answers', 20000)
    await t.key('b', 'KeyB')
    await t.until(`document.querySelector('#kanban .kcard[data-id="AP-03"]')`, 'board view')
    await sleep(400)
    await t.click('#kanban .kcard[data-id="AP-03"]')
    await t.until(`[...document.querySelectorAll('#panel .now-actions button')].find((x) => x.textContent === 'Approve')`, 'Approve in the panel')
    await t.evaluate(`[...document.querySelectorAll('#panel .now-actions button')].find((x) => x.textContent === 'Approve').click()`)
    await t.until(`document.querySelector('#toasts').textContent.includes('Approved AP-03')`, 'approved toast')
    for (let i = 0; i < 40 && task(dir, 'AP-03').state === 'proposed'; i++) await sleep(100)
    assert.equal(task(dir, 'AP-03').state, 'todo')
    // 2. The worker answers, but Orca does not list this workspace yet, for longer than the tab looks for its board:
    // it asks again, and opens the board once the workspace is listed.
    empty = true
    await b.send('Page.reload')
    await t.until(failed, 'the reason, no workspace yet', 30000)
    await sleep(8000)
    empty = false
    await t.until(board, 'the board once its workspace is listed', 15000)
    assert.deepEqual(state.problems.filter((p) => !/no board from the page or server/.test(p)), [])
  } finally {
    await b.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// Orca takes at most 64 KiB in a message: what is larger goes to the worker in parts. The board is made up, with
// accents, so its bytes are more than its characters.
test('boards and images over what Orca takes in a message: Approve, conflicts, refusals and a 2 MB image', { skip, timeout: 120000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-large-'))
  const large = (size) => {
    const x = JSON.parse(readFileSync(SAMPLE, 'utf8')), words = 'Señalización del camino según el guía de montaña, «añadida» en otoño. '
    x.tasks.filter((t) => t.state === 'done').forEach((t, i, all) => { t.desc = words.repeat(Math.ceil(size / all.length / Buffer.byteLength(words))) })
    writeFileSync(path.join(dir, 'kanvas.json'), JSON.stringify(x, null, 2) + '\n')
    return Buffer.byteLength(readFileSync(path.join(dir, 'kanvas.json')))
  }
  assert.ok(large(80 * 1024) > 76800)
  writeFileSync(path.join(dir, 'kanvas.kanvas'), 'sample fixture launcher')
  const b = await browser()
  try {
    const t = tools(b), state = await openPlugin(b, dir)
    const live = () => t.until(`document.querySelectorAll('#cards .card').length > 5 && document.querySelector('#sync .label').textContent === 'Live'`, 'graph')
    const reload = async () => { await t.evaluate(`window.__before = true`); await b.send('Page.reload'); await t.until(`!window.__before && document.readyState === 'complete'`, 'reloaded'); await live() }
    const said = (text) => t.until(`document.querySelector('#toasts').textContent.includes(${JSON.stringify(text)})`, text, 20000)
    const approve = async (id) => {
      await t.evaluate(`document.querySelectorAll('.toast').forEach((x) => x.remove()); location.hash = ''; location.hash = '${id}'`)
      await t.until(`[...document.querySelectorAll('#panel .now-actions button')].find((x) => x.textContent === 'Approve')`, `Approve on ${id}`)
      await t.evaluate(`[...document.querySelectorAll('#panel .now-actions button')].find((x) => x.textContent === 'Approve').click()`)
    }
    // On disk, and its answer in `state.writes`, which comes a little later.
    const saved = async (id) => { for (let i = 0; i < 100 && (task(dir, id).state === 'proposed' || !state.writes.includes(200)); i++) await sleep(100); return task(dir, id).state }
    const parts = () => state.asked.splice(0).filter((x) => x === 'upload').length
    const file = () => readFileSync(path.join(dir, 'kanvas.json'), 'utf8')

    // 1. Over 76 KB: approved, saved with every accent, and read back by a new tab.
    await live()
    let was = board(dir)
    await approve('AP-03')
    await said('Approved AP-03')
    assert.equal(await saved('AP-03'), 'todo')
    assert.deepEqual([state.writes.splice(0), parts()], [[200], 2])
    assert.deepEqual(board(dir).tasks.map((x) => x.desc), was.tasks.map((x) => x.desc))
    await reload()
    assert.equal(await t.evaluate(`document.querySelector('.card[data-id="AP-03"]').getAttribute('aria-label').includes('Proposed')`), false)

    // 2. Some 500 KB, and an agent writes while the parts are on their way: 409, and the page's change goes on top.
    assert.ok(large(500 * 1024) > 500 * 1024)
    await reload()
    state.asked.length = 0
    state.meet = (name, input) => {
      if (name !== 'upload' || input.at === 0) return
      state.meet = null
      assert.equal(task(dir, 'AP-03').state, 'proposed', 'nothing is written halfway')
      agent(dir, note('MP-04', 'written meanwhile'))
    }
    await approve('AP-03')
    await said('Approved AP-03')
    assert.equal(await saved('AP-03'), 'todo')
    assert.equal(task(dir, 'MP-04').notes.at(-1).text, 'written meanwhile')
    assert.deepEqual(state.writes.splice(0), [409, 200])
    assert.ok(parts() >= 20)

    // 3. Refused by Orca or by the worker: the reason, not that Kanvas stopped; the board stays as it was.
    await live()
    was = file()
    for (const [name, code, why] of [['upload', 'too_large', 'message too large'], ['board.write', 'action_failed', 'The disk is full'], ['board.write', 'timeout', 'Kanvas stopped running or cannot be reached']]) {
      state.meet = (n) => { if (n === name) throw Object.assign(new Error(code === 'timeout' ? 'timed out' : why), { code }) }
      await approve('LN-03')
      await said(`Not saved: ${why}`)
      state.meet = null
      await live()
      assert.equal(file(), was)
    }

    // 4. A 2 MB image; Orca asks to wait on the way.
    state.asked.length = 0
    let waits = 2
    state.meet = (name, input) => { if (name === 'upload' && input.at > 0 && waits-- > 0) throw Object.assign(new Error('too many messages'), { code: 'rate_limited', ...(waits ? { retryAfterMs: 300 } : {}) }) }
    const image = `Uint8Array.from({ length: 2 * 1024 * 1024 }, (_, i) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][i] ?? (i * 7) % 251)`
    const sent = await t.evaluate(`fetch('api/files', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: new Blob([${image}]) }).then((r) => r.json())`)
    assert.match(sent.path ?? JSON.stringify(sent), /^kanvas-files\/[0-9a-f]{16}\.png$/)
    assert.equal(waits < 0, true)
    assert.ok(readFileSync(path.join(dir, sent.path)).equals(Buffer.from(Uint8Array.from({ length: 2 * 1024 * 1024 }, (_, i) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][i] ?? (i * 7) % 251))))
    assert.match(await t.evaluate(`document.querySelector('#sync .label').textContent`), /Live/)
    const text = await t.evaluate(`fetch('api/files', { method: 'POST', body: new Blob(['not an image']) }).then((r) => r.json())`)
    assert.match(text.error, /Only PNG, JPEG/)
    state.meet = null

    // 5. Many messages at once: over 120 in 10 s Orca refuses them, and each one is answered in the end.
    const many = await t.evaluate(`Promise.all(Array.from({ length: 150 }, () => fetch('/api/boards').then((r) => r.status))).then((x) => x.every((s) => s === 200))`)
    assert.equal(many, true)

    // 6. Grown by an agent over what Orca passes to an editor: the tab says so.
    large(1.2 * 1024 * 1024)
    await t.until(`!document.getElementById('lost').hidden && document.getElementById('lost').innerText.includes('Orca passes at most 1 MB to an editor')`, 'why it cannot be read', 15000)
    assert.deepEqual(state.problems, [])
  } finally {
    await b.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// The tab opens while the worker restarts: it is told where its board is, and then nothing for a while, neither the
// board nor its agents.
test('a tab that recovers by itself also shows the agent of a card', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-back-'))
  writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(dir, 'kanvas.kanvas'), 'sample fixture launcher')
  const wt = { id: 'identity:wt2:local:1', kind: 'worktree', name: 'ap-04-abcdef', path: '/srv/code/x', projectId: 'app', branch: 'x', hostId: 'local' }
  const link = { project: 'app', projectName: 'app', agent: 'claude', name: wt.name, at: Date.now(), workspace: wt.id, terminal: 'term_1', error: null }
  let down = true
  const b = await browser()
  try {
    const t = tools(b)
    const state = await openPlugin(b, dir, { lose: (name) => down && name !== 'board.locate', results: {
      'workspace.list': { workspaces: [{ id: 'ws1', kind: 'folder', name: 'trailhead', path: dir, branch: null, hostId: 'local' }, wt], truncated: false },
      'storage.get': ({ key }) => ({ value: key.startsWith('agents/') ? { board: dir, cards: { 'AP-04': link } } : null }),
      'agents.list': { agents: [{ terminalId: 'term_1', title: null, agent: 'claude', state: 'working', stateStartedAt: 1 }] },
    } })
    await t.until(`!document.getElementById('welcome').hidden && !!document.querySelector('.welcome-card button')`, 'the reason', 15000)
    down = false
    await t.until(`document.querySelectorAll('#cards .card').length > 5 && document.getElementById('welcome').hidden`, 'the board, by itself', 8000)
    await t.until(`document.querySelector('.card[data-id="AP-04"] .orca-working')`, 'its agent', 8000)
    assert.deepEqual(state.problems.filter((p) => !/no board from the page or server/.test(p)), [])
  } finally {
    await b.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

/** What a test does in the dialog of Start agent…, and what it says. */
function dialog(b, t) {
  // What the dialog says: its buttons by their accessible names, the model written by hand and the prompt.
  const form = () => t.evaluate(`(() => { const says = (n) => [...document.querySelectorAll('dialog[open] .orca-pill')].find((x) => x.checkVisibility() && x.getAttribute('aria-label').startsWith(n + ': '))?.getAttribute('aria-label').slice(n.length + 2) ?? null, w = document.querySelector('dialog[open] [aria-label="Model name"]'); return { project: says('Project'), agent: says('Agent'), model: says('Model and effort'), written: w.checkVisibility() ? w.value : null, prompt: document.querySelector('dialog[open] textarea').value } })()`)
  // A press within 400 ms of the one that closed a menu does not open it again (Kanvas's rule).
  const open = async (name) => { await sleep(420); await t.click(`dialog[open] .orca-pill[aria-label^="${name}: "]`); await t.until(`document.querySelector('dialog[open] .ctx-menu[aria-label="${name}"]')`, `the menu ${name}`) }
  // The items of the open menu, with a mark before the chosen ones; the headings have a colon.
  const items = () => t.evaluate(`[...document.querySelectorAll('.ctx-menu :is(button, .ctx-head)')].filter((x) => !x.hidden).map((x) => (x.matches('button') ? x.getAttribute('aria-checked') === 'true' ? '✓ ' : '' : ': ') + (x.querySelector('.lbl')?.firstChild.textContent ?? x.textContent))`)
  const take = async (item) => {
    const at = await t.evaluate(`(() => { const x = [...document.querySelectorAll('.ctx-menu button')].find((x) => (x.querySelector('.lbl').firstChild.textContent) === ${JSON.stringify(item)}); if (!x) return null; x.scrollIntoView({ block: 'nearest' }); const r = x.getBoundingClientRect(), p = [r.x + r.width / 2, r.y + r.height / 2]; return x.contains(document.elementFromPoint(...p)) ? p : null })()`)
    assert.ok(at, `${item} can be clicked`)
    for (const type of ['mousePressed', 'mouseReleased']) await b.send('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: 'left', clickCount: 1 })
  }
  // A model leaves the menu open: Escape closes it. The other choices close it by themselves.
  const choose = async (name, item) => {
    await open(name)
    await take(item)
    if (name === 'Model and effort' && await t.evaluate(`!!document.querySelector('.ctx-menu')`)) await t.key('Escape', 'Escape', 27)
    await t.until(`!document.querySelector('.ctx-menu')`, 'the menu closed')
  }
  const write = (text, field = 'Model name') => t.evaluate(`(() => { const x = document.querySelector('dialog[open] [aria-label="${field}"]'); x.value = ${JSON.stringify(text)}; x.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  return { form, open, items, take, choose, write }
}

test('Start agent… on a ready card, its state and its pull request on the card: confirmed in the dialog, by mouse and keyboard, light and dark', { skip, timeout: 120000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-ui-')), bin = mkdtempSync(path.join(tmpdir(), 'kanvas-ui-bin-')), oldPath = process.env.PATH
  writeFileSync(path.join(bin, 'orca-ide'), `#!/bin/sh
if [ "$1" = worktree ]; then
  for a in "$@"; do case "$a" in --agent=*|--model=*|--effort=*) echo "$a" >> "${bin}/calls";; esac; done
  echo '{"ok":false,"error":{"code":"invalid_argument","message":"Agent claude model claude-haiku-5-5 does not support effort high."}}'; exit 1
fi
echo '{"ok":true,"result":{"agents":[{"id":"claude","name":"Claude","default":true},{"id":"codex","name":"Codex","default":false},{"id":"opencode","name":"OpenCode","default":false}]}}'\n`)
  chmodSync(path.join(bin, 'orca-ide'), 0o755)
  process.env.PATH = `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`
  const asked = [fakeTool(bin, 'claude'), fakeTool(bin, 'codex')]
  writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(dir, 'kanvas.kanvas'), 'sample fixture launcher')
  const PR = 'https://github.com/example/trailhead/pull/12', MR = 'https://gitlab.example.org/maps/tiles/-/merge_requests/7'
  agent(dir, (x) => {
    const of = (id) => x.tasks.find((t) => t.id === id)
    of('AP-02').state = 'done'
    of('AP-04').desc = 'Dim the screen between turns.\n\nRepo: trailhead-app'
    note('MP-04', `PR: ${PR}/files?w=1#diff).`)(x)
    of('LN-01').desc = `See ${MR}. Before it: ${PR}`
    // Nothing of this is a link to a request.
    of('BT-01').desc = `javascript:alert(1)//github.com/a/b/pull/1 http://github.com/a/b/pull/2 https://me:pw@github.com/a/b/pull/3 https://github.com/a/b/pull/4x https://github.com/pull/5 https://evil.example/?https://github.com/a/b/pull/6`
    note('BT-01', `https://github.com/a/"onmouseover="alert(1)/pull/7 https://github.com/<img src=x onerror=alert(1)>/b/pull/8`)(x)
  })
  const projects = [['app', 'trailhead-app'], ['web', 'trailhead-web'], ...['api', 'design', 'docs', 'maps', 'routes', 'tiles', 'watch'].map((x) => [x, `trailhead-${x}`]), ['notes', 'field-notes']].map(([id, name]) => ({ id, name, kind: 'git', path: `/srv/code/${name}`, hostId: 'local', hidden: false }))
  const own = { id: 'ws1', kind: 'folder', name: 'trailhead', path: dir, branch: null, hostId: 'local' }
  let workspaces = [own], agents = [], terminals = [], create = null
  const made = (p) => { workspaces = [own, { id: 'identity:wt2:local:1', kind: 'worktree', name: p.name, path: `/srv/code/${p.name}`, projectId: p.projectId, branch: p.name, hostId: 'local' }]; return 'identity:wt2:local:1' }
  const works = (p) => { agents = [{ terminalId: 'term_1', title: null, agent: p.agent, state: 'working', stateStartedAt: 1 }]; terminals = [{ id: 'term_1' }]; return { workspaceId: made(p), terminalId: 'term_1' } }
  const results = { 'workspace.list': () => ({ workspaces, truncated: false }), 'project.list': { projects, truncated: false }, 'agents.list': () => ({ agents }), 'terminal.list': () => ({ terminals, truncated: false }),
    'terminal.focus': { focused: true }, 'workspace.open': { opened: true }, 'workspace.create': (p) => create(p) }
  const b = await browser()
  try {
    await b.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false })
    await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
    const t = tools(b), state = await openPlugin(b, dir, { results }), host = state.worker.host
    const card = (id) => `.card[data-id="${id}"]`, chips = (id) => t.evaluate(`[...document.querySelectorAll('${card(id)} .orca-chip')].map((x) => x.textContent)`)
    const press = (text, within = '#panel') => t.evaluate(`(() => { const x = [...document.querySelectorAll('${within} button')].find((x) => x.textContent.includes(${JSON.stringify(text)})); x?.focus(); return !!x && document.activeElement === x })()`)
    const enter = async () => { await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }); await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }) }
    // The canvas moves when the panel opens or closes: a click waits until its target stays put.
    const click = async (sel) => {
      for (let was = null, i = 0; i < 40; i++) { const now = JSON.stringify(await t.center(sel)); if (now === was) break; was = now; await sleep(150) }
      await t.click(sel)
    }
    // Selects a card that may be under the panel, as a link to it does.
    const pick = (id) => t.evaluate(`location.hash = ''; location.hash = '${id}'`)
    // Escape goes from the panel to its card first.
    const closePanel = async () => { for (let i = 0; i < 3 && !(await t.evaluate(`document.getElementById('panel').hidden`)); i++) { await t.key('Escape', 'Escape', 27); await sleep(100) } }
    const both = async (name) => {
      if (!shots) return
      await t.evaluate(`document.querySelectorAll('.toast').forEach((x) => x.remove())`)
      for (const theme of ['light', 'dark']) {
        await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
        await sleep(250)
        await t.shot(`${name}-${theme}`)
      }
      await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
    }
    await t.until(`document.querySelectorAll('#cards .card').length > 5 && document.querySelector('#sync .label').textContent === 'Live'`, 'graph')
    await t.click('#zoom-fit')
    await sleep(700)

    // Pull requests: only real ones, made again from host and path; the other cards have nothing new.
    assert.deepEqual([await chips('MP-04'), await chips('LN-01'), await chips('BT-01')], [['PR #12'], ['MR !7 +1'], []])
    assert.equal(await t.evaluate(`document.querySelectorAll('.orca-chip').length`), 2)
    assert.match(await t.evaluate(`document.querySelector('${card('LN-01')}').getAttribute('aria-label')`), /, Merge request 7 on gitlab\.example\.org$/)
    await click(`${card('MP-04')} a.orca-chip`)
    await t.until(`window.__opened?.length`, 'the link opened')
    assert.deepEqual(await t.evaluate('window.__opened'), [PR])
    assert.equal(await t.evaluate(`document.getElementById('panel').hidden`), true, 'the click on the link is not a click on the card')
    await click(`${card('LN-01')} .card-title`)
    await t.until(`document.querySelectorAll('#panel .orca-links a').length === 2`, 'both links in the panel')
    assert.deepEqual(await t.evaluate(`[...document.querySelectorAll('#panel .orca-links a')].map((a) => a.href)`), [MR, PR])

    // Only a ready card offers an agent; closing the dialog starts nothing.
    await pick('BT-02')
    await t.until(`document.querySelector('#panel .p-title')?.value === 'Compare guidance with a paper map'`, 'a blocked card')
    assert.equal(await press('Start agent…'), false)
    await pick('AP-04')
    await t.until(`document.querySelector('#panel .now.s-todo')`, 'the ready card')
    await t.evaluate(`(() => { const x = [...document.querySelectorAll('#panel button')].find((x) => x.textContent.includes('Start agent…')); x.click(); x.click() })()`)
    await t.until(`document.querySelector('dialog[open] textarea')`, 'the dialog')
    await sleep(300)
    assert.equal(await t.evaluate(`document.querySelectorAll('dialog[open]').length`), 1, 'a double click opens one')
    const { form, open, items, take, choose, write } = dialog(b, t)
    // What the pictures show instead of this test's temporary folder.
    const pretty = (text) => t.evaluate(`(() => { const x = document.querySelector('dialog[open] textarea'); x.value = ${JSON.stringify(text)}; x.scrollTop = 0 })()`)
    const size = (width, height) => b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    const first = await form()
    assert.deepEqual([first.project, first.agent], ['trailhead-app', 'Claude'])
    assert.ok(first.prompt.includes(`kanvas --board ${path.join(dir, 'kanvas.json')} show AP-04`) && !first.prompt.includes('Dim the screen'))
    assert.equal(await t.evaluate(`document.querySelectorAll('dialog[open] :is(select, datalist)').length`), 0, 'no list drawn by the system')
    // The model and the effort: empty at first, the effort only with a model, and each agent with its own.
    assert.deepEqual([first.model, first.written], ['Default model', null])
    await open('Model and effort')
    await t.until(`document.querySelector('.ctx-menu .orca-models').textContent.includes('Opus 4.6')`, 'the models Claude says it has')
    const efforts = [': Effort', '✓ Default effort', 'Low', 'Medium', 'High', 'XHigh', 'Max']
    const models = ['Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', 'Haiku 5.5', 'Opus 5.5', 'Sonnet 5.5', 'Fable 5.1', 'Haiku 4.5', 'Sonnet 5', 'Opus 5', 'Fable 5', 'Opus 4.8', 'Opus 4.7', 'Opus 4.6']
    assert.deepEqual(await items(), [': Model', '✓ Default', ...models, 'Other…', ': Effort: choose a model first'])
    assert.equal(await t.evaluate(`document.querySelector('.ctx-menu [aria-checked=true] small').textContent`), 'Fable 5.2', 'what Default is')
    await both('agent-dialog-1600-model-default')
    await t.key('Escape', 'Escape', 27)
    assert.ok(await t.evaluate(`!document.querySelector('.ctx-menu') && !!document.querySelector('dialog[open]') && document.activeElement.matches('.orca-pill')`), 'Escape closes the menu only')
    // Both in one go: the model leaves the menu open where it was, with the focus on it, and the effort closes it.
    await open('Model and effort')
    const place = () => t.evaluate(`Promise.all(document.querySelector('.ctx-menu').getAnimations().map((x) => x.finished)).then(() => JSON.stringify(['.ctx-menu', '.orca-models', '.orca-efforts'].map((x) => document.querySelector(x).getBoundingClientRect())))`), before = await place()
    await take('Haiku 5.5')
    assert.deepEqual(await items(), [': Model', 'Default', ...models.map((x) => (x === 'Haiku 5.5' ? `✓ ${x}` : x)), 'Other…', ...efforts])
    assert.deepEqual([await place(), await t.evaluate(`document.activeElement.querySelector('.lbl').firstChild.textContent`), (await form()).model], [before, 'Haiku 5.5', 'Haiku 5.5'])
    // Only the levels its tool gives for that model: none for this one, and no XHigh for the other.
    await take('Haiku 4.5')
    assert.deepEqual([(await items()).slice(-2), await place()], [['Other…', ': Haiku 4.5 has no effort levels'], before])
    await take('Opus 4.6')
    assert.deepEqual((await items()).slice(-6), [': Effort', '✓ Default effort', 'Low', 'Medium', 'High', 'Max'])
    await take('Default')
    assert.deepEqual((await items()).slice(-1), [': Effort: choose a model first'])
    await take('Haiku 5.5')
    await take('XHigh')
    assert.ok(await t.evaluate(`!document.querySelector('.ctx-menu') && document.activeElement.matches('.orca-pill')`), 'the effort closes it')
    assert.equal((await form()).model, 'Haiku 5.5 XHigh')
    await choose('Model and effort', 'Opus 4.6')
    assert.equal((await form()).model, 'Opus 4.6', 'a level this one does not have')
    await open('Model and effort')
    assert.ok(await t.evaluate(`(() => { const r = document.querySelector('.orca-models [aria-checked=true]').getBoundingClientRect(); return document.elementFromPoint(r.x + 20, r.y + r.height / 2)?.closest('button')?.getAttribute('aria-checked') === 'true' })()`), 'the chosen one is in sight')
    await t.key('Escape', 'Escape', 27)
    // The same with the keyboard: the box finds a model by its name or its id, not by what is said of Default.
    await press('Opus 4.6', 'dialog[open]')
    await sleep(420)
    await enter()
    await t.until(`document.activeElement?.matches('.ctx-menu input')`, 'the search box')
    await enter()
    assert.equal((await form()).model, 'Opus 4.6', 'nothing written, nothing changed')
    await b.send('Input.insertText', { text: 'fable' })
    assert.deepEqual(await items(), [': Model', 'Fable 5.2', 'Fable 5.1', 'Fable 5', 'Other…', ': Effort', '✓ Default effort', 'Low', 'Medium', 'High', 'Max'])
    await t.key('ArrowDown', 'ArrowDown', 40)
    await t.key('ArrowDown', 'ArrowDown', 40)
    await enter()
    assert.equal((await form()).model, 'Fable 5.1')
    for (let i = 0; i < 4; i++) await t.key('ArrowDown', 'ArrowDown', 40)
    await enter()
    assert.ok(await t.evaluate(`!document.querySelector('.ctx-menu')`))
    assert.equal((await form()).model, 'Fable 5.1 Low')
    await choose('Model and effort', 'Haiku 5.5')
    await choose('Model and effort', 'High')
    await choose('Agent', 'Codex')
    assert.equal((await form()).model, 'Default model')
    // Written by hand, the model and its effort: only their shape is checked, and Enter starts nothing.
    const at = () => t.evaluate(`document.activeElement.getAttribute('aria-label') ?? document.activeElement.textContent`)
    await choose('Model and effort', 'Other…')
    assert.equal(await at(), 'Model name')
    await t.click('dialog[open] button.primary')
    await sleep(200)
    assert.ok(await t.evaluate(`!!document.querySelector('dialog[open] [aria-label="Model name"]:invalid')`), 'Other… needs a name')
    await b.send('Input.insertText', { text: 'gpt-9' })
    await enter()
    assert.equal(await at(), 'Effort, optional')
    await b.send('Input.insertText', { text: 'very high' })
    await enter()
    assert.ok(await t.evaluate(`!!document.querySelector('dialog[open] [aria-label="Effort, optional"]:invalid') && document.activeElement.matches(':invalid')`), 'not an effort')
    await write('ultra', 'Effort, optional')
    await enter()
    assert.deepEqual([await at(), await t.evaluate(`!!document.querySelector('dialog[open]')`)], ['Start agent', true])
    assert.deepEqual([(await form()).written, (await form()).model], ['gpt-9', 'gpt-9 Ultra'])
    await open('Model and effort')
    assert.ok((await items()).includes('GPT-6.1-Sol'))
    assert.deepEqual((await items()).slice(-2), ['✓ Other…', ': Effort: write it next to the model'])
    await t.key('Escape', 'Escape', 27)
    await pretty(first.prompt.replaceAll(dir, '/home/me/plans/trailhead'))
    await both('agent-dialog-1600-other')
    await size(800, 900)
    await sleep(200)
    await both('agent-dialog-800-other')
    await size(1600, 1000)
    await sleep(200)
    await open('Model and effort')
    await b.send('Input.insertText', { text: 'sol' })
    assert.deepEqual((await items()).slice(0, 4), [': Model', 'GPT-6.1-Sol', 'GPT-6-Sol', 'GPT-5.6-Sol'])
    await t.key('Escape', 'Escape', 27)
    await choose('Agent', 'OpenCode')
    assert.deepEqual([(await form()).model, (await form()).written], [null, null], 'Orca takes no model for this one here')
    await choose('Agent', 'Claude')
    assert.deepEqual([(await form()).model, (await form()).written], ['Haiku 5.5 High', null])
    await choose('Model and effort', 'Other…')
    assert.equal(await t.evaluate(`document.querySelector('dialog[open] [aria-label="Effort, optional"]').value`), 'high')
    await write('--yolo')
    await t.click('dialog[open] button.primary')
    await sleep(200)
    assert.ok(await t.evaluate(`!!document.querySelector('dialog[open] [aria-label="Model name"]:invalid')`), 'not a model')
    await choose('Model and effort', 'Haiku 5.5')
    assert.equal((await form()).model, 'Haiku 5.5 High')

    // By keyboard: the arrows, Enter, and a box to search a long list.
    await press('Claude', 'dialog[open]')
    await enter()
    await t.until(`document.activeElement?.matches('.ctx-menu [aria-checked=true]')`, 'on the chosen one')
    await t.key('ArrowDown', 'ArrowDown', 40)
    await enter()
    assert.equal((await form()).agent, 'Codex')
    await choose('Agent', 'Claude')
    await press('trailhead-app', 'dialog[open]')
    await enter()
    await t.until(`document.activeElement?.matches('.ctx-menu input')`, 'the search box')
    assert.equal((await items()).length, 10)
    await b.send('Input.insertText', { text: 'D-W' })
    assert.deepEqual(await items(), ['trailhead-web', 'trailhead-watch'])
    await t.key('ArrowDown', 'ArrowDown', 40)
    await t.key('ArrowDown', 'ArrowDown', 40)
    assert.match(await t.evaluate(`document.activeElement.textContent`), /^trailhead-watch/)
    await enter()
    assert.equal((await form()).project, 'trailhead-watch')
    await sleep(420)
    await press('trailhead-watch', 'dialog[open]')
    await enter()
    await b.send('Input.insertText', { text: 'code/trailhead-app' })
    await enter()
    assert.equal((await form()).project, 'trailhead-app')

    // Narrow, low and wide: all of the dialog's row, and each menu, inside the window.
    for (const [w, h] of [[800, 900], [800, 420], [360, 640], [1600, 1000]]) {
      await size(w, h)
      await sleep(200)
      if (h > 420 && w > 360) await both(`agent-dialog-${w}`)
      for (const name of ['Project', 'Agent', 'Model and effort']) {
        await open(name)
        assert.deepEqual(await t.evaluate(`['.ctx-menu', 'dialog[open]'].map((x) => { const r = document.querySelector(x).getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && document.querySelector('dialog[open]').scrollWidth <= document.querySelector('dialog[open]').clientWidth })`), [true, true], `${name} at ${w}x${h}`)
        if (w > 360) await both(`agent-dialog-${w}${h === 420 ? '-low' : ''}-${name.split(' ')[0].toLowerCase()}`)
        await t.key('Escape', 'Escape', 27)
      }
    }
    await pretty(first.prompt)
    // Orca refuses it: its reason, and the choice is still there.
    await t.click('dialog[open] button.primary')
    await t.until(`document.body.innerText.includes('No agent was started on AP-04: Agent claude model claude-haiku-5-5 does not support effort high.')`, 'why the model was refused')
    assert.equal(readFileSync(path.join(bin, 'calls'), 'utf8'), '--agent=claude\n--model=claude-haiku-5-5\n--effort=high\n')
    assert.ok(await press('Start agent…'))
    await enter()
    await t.until(`document.querySelector('dialog[open] textarea')`, 'the dialog after the refusal')
    const refused = await form()
    assert.deepEqual([refused.agent, refused.model], ['Claude', 'Haiku 5.5 High'])
    await choose('Model and effort', 'Default')
    assert.equal((await form()).model, 'Default model')
    await choose('Model and effort', 'Opus 5.6')
    assert.equal((await form()).model, 'Opus 5.6 High')
    await t.key('Escape', 'Escape', 27)
    await t.until(`!document.querySelector('dialog')`, 'closed')
    assert.deepEqual(host.callsOf('workspace.create'), [])

    // By keyboard. Without a project it does not go on; a refusal keeps what was typed.
    create = () => { throw hostError('action_failed', 'the disk is full') }
    const [gone] = projects.splice(0, 1) // Orca no longer has the project chosen before
    assert.ok(await press('Start agent…'))
    await enter()
    await t.until(`document.activeElement?.closest('dialog[open]')`, 'the dialog has the focus')
    assert.equal((await form()).project, 'Choose a project')
    projects.unshift(gone)
    await t.click('dialog[open] button.primary')
    await t.until(`document.querySelector('dialog[open] .ctx-menu[aria-label="Project"]')`, 'a project is needed: its menu opens')
    await t.key('Escape', 'Escape', 27)
    await choose('Model and effort', 'Default')
    await t.evaluate(`document.querySelector('dialog[open] textarea').value = 'My own words'`)
    await choose('Project', 'trailhead-web')
    await t.click('dialog[open] button.primary')
    await t.until(`document.body.innerText.includes('No agent was started on AP-04: the disk is full')`, 'why it did not start')
    assert.deepEqual(await chips('AP-04'), [])
    await press('Start agent…')
    await enter()
    await t.until(`document.querySelector('dialog[open] textarea')`, 'the dialog again')
    const again = await form()
    assert.deepEqual([again.project, again.prompt], ['trailhead-web', 'My own words'])
    create = works
    await choose('Agent', 'Codex')
    await choose('Model and effort', 'Default')
    await t.click('dialog[open] button.primary')
    await t.until(`document.querySelector('${card('AP-04')} .orca-working')`, 'the agent on its card')
    const calls = host.callsOf('workspace.create')
    assert.equal(calls.length, 2)
    assert.deepEqual({ ...calls[1], name: null }, { projectId: 'web', hostId: 'local', name: null, agent: 'codex', prompt: 'My own words' })

    // Its state, for eyes and for a screen reader; no other one can start; a click and a key go to its terminal.
    assert.deepEqual(await chips('AP-04'), ['Working'])
    assert.match(await t.evaluate(`document.querySelector('${card('AP-04')}').getAttribute('aria-label')`), /To do, agent working$/)
    assert.equal(await t.evaluate(`document.querySelector('${card('AP-04')} button.orca-chip').getAttribute('aria-label')`), 'Agent codex is working. Go to it')
    assert.equal(await press('Start agent…'), false)
    await closePanel()
    await click(`${card('AP-04')} button.orca-chip`)
    for (let i = 0; i < 50 && !host.callsOf('terminal.focus').length; i++) await sleep(50)
    assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'term_1' }])
    assert.equal(await t.evaluate(`document.getElementById('panel').hidden`), true)
    await pick('AP-04')
    await t.until(`document.querySelector('#panel .orca-links')`, 'its row in the panel')
    assert.ok(await press('Go to terminal'))
    await enter()
    for (let i = 0; i < 50 && host.callsOf('terminal.focus').length < 2; i++) await sleep(50)
    assert.equal(host.callsOf('terminal.focus').length, 2)
    // The agent starts the card and links its pull request; an event of Orca says it waits.
    agent(dir, (x) => { Object.assign(x.tasks.find((t) => t.id === 'AP-04'), { state: 'doing', started: { at: new Date().toISOString().slice(0, 19) + 'Z', by: 'codex' } }); note('AP-04', 'Dimming works between turns.\n\nPR: https://github.com/example/trailhead/pull/15')(x) })
    agents[0].state = 'waiting'
    await state.worker.emit('agent.status.changed', { workspaceId: 'web::/srv/code/x', workspaceListId: 'identity:wt2:local:1', paneKey: 'p', state: 'waiting', receivedAt: 1 })
    assert.ok(state.worker.posts.some((p) => p.event === 'agents'))
    await t.evaluate(`__orcaPost('agents', {})`)
    await t.until(`document.querySelector('${card('AP-04')} .orca-waiting') && document.querySelector('${card('AP-04')} a.orca-chip')`, 'waiting, with its pull request, as the event says so', 1500)
    assert.deepEqual(await chips('AP-04'), ['Waiting', 'PR #15'])
    // Nothing goes past the card's edge, in the Graph or in the Board.
    const inside = (sel) => t.evaluate(`(() => { const c = document.querySelector('${sel}').getBoundingClientRect(); return [...document.querySelectorAll('${sel} .card-foot > *')].every((x) => { const r = x.getBoundingClientRect(); return r.left >= c.left && r.right <= c.right && r.bottom <= c.bottom && r.width > 0 }) })()`)
    assert.ok(await inside(card('AP-04')))
    await both('agent-graph')
    await closePanel()
    await t.key('b', 'KeyB')
    await t.until(`document.querySelectorAll('.kcard .orca-chip').length === 4`, 'the same in the Board')
    assert.ok(await inside('.kcard[data-id="AP-04"]'))
    await sleep(500)
    await both('agent-board')
    await t.key('g', 'KeyG')
    await t.until(`!document.getElementById('graph-view').hidden`, 'graph')

    // Its terminal is closed, with no event: the card says so by itself, and another agent can start from To do.
    agents = []; terminals = []
    agent(dir, (x) => { x.tasks.find((t) => t.id === 'AP-04').state = 'todo' })
    await t.until(`document.querySelector('${card('AP-04')} .orca-closed')`, 'closed', 12000)
    await pick('AP-04')
    await t.until(`document.querySelector('#panel .orca-links')?.innerText.includes('its terminal is closed')`, 'said in the panel')
    await t.until(`[...document.querySelectorAll('#panel button')].some((x) => x.textContent.includes('Start agent…'))`, 'To do again, with Start agent…')
    create = (p) => { const id = made(p); throw hostError('action_failed', `codex could not start; the workspace was created: ${id}`) }
    assert.ok(await press('Start agent…'))
    await enter()
    await t.until(`document.querySelector('dialog[open] textarea')`, 'the dialog')
    await t.click('dialog[open] button.primary')
    await t.until(`document.querySelector('${card('AP-04')} .orca-failed')`, 'not started')
    assert.match(await t.evaluate(`document.querySelector('#panel .orca-links').innerText`), /did not start: codex could not start; the workspace was created: identity:wt2:local:1/)
    assert.ok(await press('Open workspace'))
    await enter()
    for (let i = 0; i < 50 && !host.callsOf('workspace.open').length; i++) await sleep(50)
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'identity:wt2:local:1' }])
    assert.deepEqual(asked.map((x) => x.calls().length), [1, 1], 'each tool was asked once, for all these dialogs')
    assert.ok(!/agents|workspace|identity:wt2/.test(readFileSync(path.join(dir, 'kanvas.json'), 'utf8')), 'nothing of it in kanvas.json')
    assert.deepEqual(state.refused, [])
    assert.deepEqual(state.problems, [])
    assert.deepEqual(state.worker.refusals, [])
  } finally {
    await b.close()
    process.env.PATH = oldPath
    for (const d of [dir, bin]) rmSync(d, { recursive: true, force: true })
  }
})

test('Start agent…: models that come late, a tool that fails, a model no longer in the list, and no list of agents', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-ui-')), bin = mkdtempSync(path.join(tmpdir(), 'kanvas-ui-bin-')), oldPath = process.env.PATH
  const listed = `[ "$1" = agent ] && { echo '{"ok":true,"result":{"agents":[{"id":"claude","name":"Claude","default":true},{"id":"codex","name":"Codex","default":false},{"id":"cursor","name":"Cursor","default":false}]}}'; exit; }`
  const refuses = `for a in "$@"; do case "$a" in --agent=*|--model=*|--effort=*) echo "$a" >> "${bin}/calls";; esac; done\necho '{"ok":false,"error":{"code":"invalid_argument","message":"no such model."}}'; exit 1`
  script(bin, 'orca-ide', `${listed}\n${refuses}`)
  process.env.PATH = `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`
  const [claude, codex, cursor] = ['claude', 'codex', 'cursor-agent'].map((x) => fakeTool(bin, x))
  writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(dir, 'kanvas.kanvas'), 'sample fixture launcher')
  agent(dir, (x) => { x.tasks.find((t) => t.id === 'AP-02').state = 'done'; x.tasks.find((t) => t.id === 'AP-04').desc = 'Repo: trailhead-app' })
  const kept = { models: { claude: { model: 'claude-gone-1', effort: 'high' } } }
  const b = await browser()
  try {
    const size = (width, height) => b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await size(1600, 1000)
    await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
    const state = await openPlugin(b, dir, { results: {
      'project.list': { projects: [{ id: 'app', name: 'trailhead-app', kind: 'git', path: '/srv/code/trailhead-app', hostId: 'local', hidden: false }], truncated: false },
      'storage.get': ({ key }) => ({ value: kept[key] ?? null }), 'storage.set': ({ key, value }) => { kept[key] = value; return { ok: true } },
    } })
    const t = tools(b), { form, open, items, take, choose, write } = dialog(b, t)
    await t.until(`document.querySelectorAll('#cards .card').length > 5 && document.querySelector('#sync .label').textContent === 'Live'`, 'graph')
    await t.evaluate(`location.hash = 'AP-04'`)
    const start = async () => {
      await t.until(`[...document.querySelectorAll('#panel button')].some((x) => x.textContent.includes('Start agent…'))`, 'the ready card')
      await t.evaluate(`[...document.querySelectorAll('#panel button')].find((x) => x.textContent.includes('Start agent…')).click()`)
      await t.until(`document.querySelector('dialog[open] textarea')`, 'the dialog')
      if (shots) await t.evaluate(`document.querySelector('dialog[open] textarea').value = 'Work on card AP-04 of a Kanvas board.'`)
    }
    const both = async (name) => {
      if (!shots) return
      const menu = await t.evaluate(`(document.querySelectorAll('.toast').forEach((x) => x.remove()), document.querySelector('.ctx-menu').getAttribute('aria-label'))`)
      // Another size closes the menu.
      const sized = async (width) => { await size(width, 1000); await sleep(200); if (!(await t.evaluate(`!!document.querySelector('.ctx-menu')`))) await open(menu) }
      for (const width of [1600, 800]) {
        await sized(width)
        for (const theme of ['light', 'dark']) {
          await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
          await sleep(250)
          await t.shot(`agent-dialog-${width}-${name}-${theme}`)
        }
      }
      await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
      await sized(1600)
    }
    const shows = (text) => t.until(`document.querySelector('.ctx-menu .orca-models')?.textContent.includes(${JSON.stringify(text)})`, text)
    const wait = async (tool, n = 1) => { for (let i = 0; i < 100 && tool.calls().length < n; i++) await sleep(20); assert.equal(tool.calls().length, n) }
    // Where the menu, its box and its first two choices are, and what has the focus.
    const place = () => t.evaluate(`Promise.all(document.querySelector('.ctx-menu').getAnimations().map((x) => x.finished)).then(() => JSON.stringify([...[document.querySelector('.ctx-menu'), document.querySelector('.ctx-menu input'), ...[...document.querySelectorAll('.orca-models button')].slice(0, 2)].map((x) => { const r = x.getBoundingClientRect(); return [r.x, r.y, r.height].map(Math.round) }), document.activeElement.querySelector('.lbl').firstChild.textContent]))`)

    // The dialog does not wait for the tools. Two quick changes: each answer goes to its agent, in whatever order.
    for (const x of [claude, codex]) x.hold()
    await start()
    assert.deepEqual([(await form()).agent, (await form()).model], ['Claude', 'claude-gone-1 High'], 'the last one used')
    await choose('Agent', 'Codex')
    await choose('Agent', 'Claude')
    await Promise.all([wait(claude), wait(codex)])
    await open('Model and effort')
    const waiting = [': Model', 'Default', '✓ claude-gone-1', ': Asking Claude for its models…', 'Other…', ': Effort', 'Default effort', '✓ High']
    assert.deepEqual(await items(), waiting)
    await both('loading')
    codex.release()
    await sleep(400)
    assert.deepEqual(await items(), waiting, 'the answer of the other agent')
    // The late answer: what was chosen meanwhile stays, and so does the open menu, with the focus in it.
    await take('Default')
    await t.evaluate(`document.activeElement.blur(); document.querySelector('.orca-models button').focus()`)
    const before = await place()
    claude.release()
    await shows('Opus 5.6')
    assert.equal(await place(), before)
    assert.deepEqual((await items()).slice(0, 4), [': Model', '✓ Default', 'claude-gone-1', 'Opus 5.6'])
    assert.equal((await form()).model, 'Default model')
    // The one that is no longer in the list says so, stays with its effort, and can be launched.
    assert.equal(await t.evaluate(`document.querySelectorAll('.orca-models button')[1].querySelector('small').textContent`), 'not in the list')
    await take('Opus 5.6')
    await take('claude-gone-1')
    assert.deepEqual((await items()).slice(-3), [': Effort', 'Default effort', '✓ High'])
    await take('High')
    await choose('Agent', 'Codex')
    await open('Model and effort')
    await shows('GPT-5.5')
    await both('codex')
    await t.key('Escape', 'Escape', 27)
    await choose('Agent', 'Claude')
    await open('Model and effort')
    await take('Opus 5.6')
    await both('claude')
    await take('claude-gone-1')
    await take('High')
    assert.equal((await form()).model, 'claude-gone-1 High')
    await t.click('dialog[open] button.primary')
    await t.until(`document.body.innerText.includes('No agent was started on AP-04: no such model.')`, 'Orca has the last word')
    assert.equal(readFileSync(path.join(bin, 'calls'), 'utf8'), '--agent=claude\n--model=claude-gone-1\n--effort=high\n')

    // A tool that fails: its own reason; Default and Other… still work, and it can be asked again.
    cursor.fail(LOGIN)
    await start()
    assert.equal((await form()).model, 'claude-gone-1 High', 'left as it was')
    await choose('Agent', 'Cursor')
    await open('Model and effort')
    await shows('Try again')
    assert.deepEqual((await items()).slice(0, 5), [': Model', '✓ Default', `: Cursor gave no list of models: ${LOGIN.trim().slice(7)}`, 'Try again', 'Other…'])
    await t.key('Escape', 'Escape', 27)
    await open('Model and effort')
    await both('failed')
    await take('Other…')
    await write('<b>x</b>')
    assert.ok(await t.evaluate(`!!document.querySelector('dialog[open] [aria-label="Model name"]:invalid')`))
    await write('auto')
    await choose('Model and effort', 'Default')
    cursor.fail('')
    cursor.says('Available models\n\nauto - <img src=x onerror=alert(1)> (current)\n')
    await open('Model and effort')
    const placed = () => t.evaluate(`Promise.all(document.querySelector('.ctx-menu').getAnimations().map((x) => x.finished)).then(() => JSON.stringify(document.querySelector('.ctx-menu').getBoundingClientRect()))`), menu = await placed()
    await take('Try again')
    await shows('<img src=x onerror=alert(1)>')
    assert.equal(await placed(), menu)
    assert.equal(await t.evaluate(`document.querySelectorAll('.ctx-menu img').length`), 0, 'text, never HTML')
    assert.equal(cursor.calls().length, 2)
    await t.key('Escape', 'Escape', 27)
    await t.key('Escape', 'Escape', 27)
    await t.until(`!document.querySelector('dialog')`, 'closed')
    assert.deepEqual([claude.calls().length, codex.calls().length], [1, 1], 'opened again, not asked again')

    // Without Orca's list: the last agent used, or one written by hand, and why.
    script(bin, 'orca-ide', `[ "$1" = agent ] && { echo '{"ok":false,"error":{"code":"x","message":"Orca is not running"}}'; exit 1; }\n${refuses}`)
    await start()
    assert.match(await t.evaluate(`document.querySelector('dialog[open] .orca-why').textContent`), /^Orca did not list the agents of this computer: Orca is not running\. Run `orca-ide agent installed`/)
    assert.equal((await form()).agent, 'claude')
    await open('Agent')
    assert.deepEqual(await items(), ['✓ claude', 'Other…'])
    await both('no-agents')
    await take('Other…')
    await t.click('dialog[open] button.primary')
    await sleep(200)
    assert.ok(await t.evaluate(`!!document.querySelector('dialog[open] [aria-label="Agent id"]:invalid')`), 'an agent is needed')
    await b.send('Input.insertText', { text: 'opencode' })
    assert.equal((await form()).model, null)
    await write('codex', 'Agent id')
    assert.deepEqual([(await form()).agent, (await form()).model], ['codex', 'Default model'])
    await choose('Model and effort', 'GPT-5.5')
    await t.click('dialog[open] button.primary')
    await t.until(`!document.querySelector('dialog')`, 'sent')
    for (let i = 0; i < 100 && !readFileSync(path.join(bin, 'calls'), 'utf8').includes('codex'); i++) await sleep(20)
    assert.ok(readFileSync(path.join(bin, 'calls'), 'utf8').endsWith('--agent=codex\n--model=gpt-5.5\n'))

    // A late list with the remembered model in it: its name comes, and it and its effort stay where they are, chosen.
    await t.until(`document.body.innerText.includes('No agent was started')`, 'refused')
    script(bin, 'orca-ide', `${listed}\n${refuses}`)
    limits.keepMs = 0
    kept.models.claude = { model: 'haiku', effort: 'high' }
    claude.hold()
    await start()
    await choose('Agent', 'Claude')
    await open('Model and effort')
    await shows('Asking Claude')
    await t.evaluate(`document.querySelector('.orca-efforts [aria-checked=true]').focus()`)
    const spot = () => t.evaluate(`(() => { const r = document.activeElement.getBoundingClientRect(); return [document.activeElement.textContent, ...[r.x, r.y].map(Math.round)].join() })()`), was = [await place(), await spot()]
    claude.release()
    await shows('Opus 5.6')
    assert.deepEqual([await place(), await spot()], was)
    const late = await items()
    assert.deepEqual([late.slice(0, 4), late.slice(-7)], [[': Model', 'Default', '✓ Haiku 5.5', 'Opus 5.6'], [': Effort', 'Default effort', '✓ High', 'Low', 'Medium', 'XHigh', 'Max']])
    assert.equal((await form()).model, 'Haiku 5.5 High')
    await t.key('Escape', 'Escape', 27)
    await open('Model and effort')
    assert.deepEqual((await items()).slice(0, 6), [': Model', 'Default', 'Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', '✓ Haiku 5.5'], 'in its order the next time')
    assert.ok(!(await t.evaluate(`document.querySelector('.orca-models').textContent`)).includes('not in the list'), 'remembered by its short name, it is that row')
    // A short name written by hand is its row too, with its levels and the effort written.
    await take('Other…')
    await write('opus')
    await write('brand-new', 'Effort, optional')
    await open('Model and effort')
    assert.deepEqual((await items()).slice(0, 3), [': Model', 'Default', '✓ Opus 5.6'])
    assert.deepEqual((await items()).slice(-9), ['Other…', ': Effort', 'Default effort', 'Low', 'Medium', 'High', 'XHigh', 'Max', '✓ Brand-new'])
    await t.key('Escape', 'Escape', 27)
    // Each one is launched by the id of the list, also when Start agent is pressed before the list is there.
    const sent = async (what) => {
      writeFileSync(path.join(bin, 'calls'), '')
      await t.evaluate(`document.querySelectorAll('.toast').forEach((x) => x.remove())`)
      await t.click('dialog[open] button.primary')
      await what?.()
      await t.until(`document.body.innerText.includes('No agent was started')`, 'refused')
      return readFileSync(path.join(bin, 'calls'), 'utf8')
    }
    assert.equal(await sent(), '--agent=claude\n--model=claude-opus-5-6\n--effort=brand-new\n')
    assert.deepEqual(kept.models.claude, { model: 'claude-opus-5-6', effort: 'brand-new' })
    claude.hold()
    await start()
    await choose('Model and effort', 'Other…')
    await write('haiku')
    await write('high', 'Effort, optional')
    assert.equal(await sent(async () => { await sleep(300); assert.equal(readFileSync(path.join(bin, 'calls'), 'utf8'), ''); claude.release() }), '--agent=claude\n--model=claude-haiku-5-5\n--effort=high\n')
    assert.deepEqual([state.refused, state.problems, state.worker.refusals, state.worker.host.callsOf('workspace.create')], [[], [], [], []])
  } finally {
    limits.keepMs = 5 * 60000
    await b.close()
    process.env.PATH = oldPath
    for (const d of [dir, bin]) rmSync(d, { recursive: true, force: true })
  }
})

/** What the tests of who hears of a board do in the page: `approve` a card in its panel, and wait for its `chip` or a `toast`.
 *  What the worker posts reaches the page, until `stop`. */
function crewTools(t, state) {
  let n = 0
  const relay = setInterval(() => { for (; n < state.worker.posts.length; n++) t.evaluate(`window.__orcaPost?.(${JSON.stringify(state.worker.posts[n].event)}, {})`).catch(() => {}) }, 50)
  return {
    stop: () => clearInterval(relay),
    toast: (text) => t.until(`document.querySelector('#toasts').textContent.includes(${JSON.stringify(text)})`, text),
    chip: (id, word) => t.until(`document.querySelector('.card[data-id="${id}"] .orca-chip')?.textContent === '${word}'`, `${id} ${word}`),
    /** Opens a card's panel, and writes a note in it. */
    open: (id) => t.evaluate(`location.hash = ''; location.hash = '${id}'`).then(() => t.until(`document.querySelector('#panel').textContent.includes('${id}') && document.querySelector('#panel .note-form textarea')`, id)),
    note: (text) => t.evaluate(`{ const x = document.querySelector('#panel .note-form textarea'); x.focus(); x.value = ${JSON.stringify(text)}; x.dispatchEvent(new Event('input')); [...document.querySelectorAll('#panel .note-form button')].find((b) => b.textContent === 'Add note').click() }`),
    approve: (id) => t.evaluate(`location.hash = ''; location.hash = '${id}'`).then(() => t.until(`document.querySelector('#panel .p-id, #panel').textContent.includes('${id}') && [...document.querySelectorAll('#panel .now-actions button')].some((x) => x.textContent === 'Approve')`, id))
      .then(() => t.evaluate(`[...document.querySelectorAll('#panel .now-actions button')].find((x) => x.textContent === 'Approve').click()`)),
    /** One capture in light and dark, wide and narrow; then wide again (a narrow page does not draw the graph under a panel). */
    async shots(b, name) {
      for (const [theme, width] of [['light', 1500], ['dark', 1500], ['light', 560], ['dark', 560]]) {
        await b.send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false })
        await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
        await sleep(300)
        await t.shot(`${name}-${theme}-${width}`)
      }
      await b.send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false })
    },
  }
}

test('A bot on the board: Approve says it is told, and the card shows who has it by itself: not sent, sent, received, its agent', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-ui-')), bin = mkdtempSync(path.join(tmpdir(), 'kanvas-fake-orca-')), oldPath = process.env.PATH
  writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(dir, 'kanvas.kanvas'), 'sample fixture launcher')
  const says = (out) => { for (const name of ['orca', 'orca-ide']) { writeFileSync(path.join(bin, name), `#!/bin/sh\necho '${JSON.stringify(out)}'\n`); chmodSync(path.join(bin, name), 0o755) } }
  says({ ok: false, error: { code: 'bot_paused', message: 'paused' } })
  const b = await browser(), was = { ...io }
  const theirs = { terminalId: 'term_9', title: null, agent: 'codex', state: 'working', stateStartedAt: 1 }
  const results = { 'agents.list': () => ({ agents: [{ ...theirs }] }), 'terminal.focus': { focused: true }, 'workspace.list': { truncated: false, workspaces: [{ id: 'ws1', kind: 'folder', name: 'trailhead', path: dir, branch: null, hostId: 'local' }, { id: 'w9', kind: 'worktree', name: 'narrow-screens', path: '/srv/code/narrow-screens', projectId: 'app', branch: 'x', hostId: 'local' }] } }
  let page
  Object.assign(io, { delayMs: 1500, retryMs: 1500 })
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`
  try {
    await b.send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false })
    const t = tools(b), state = await openPlugin(b, dir, { results })
    page = crewTools(t, state)
    await t.until(`document.querySelectorAll('#cards .card').length > 5 && document.querySelector('#sync .label').textContent === 'Live'`, 'graph')
    await t.click('#zoom-fit')
    const board = path.join(dir, 'kanvas.json')
    await state.worker.request('bots.set', { board: 'ws1', bot: { id: 'b-1', name: 'Marta' } }, { panel: 'boards' })
    await sleep(300)
    await page.approve('AP-03')
    await page.toast('Approved AP-03. Marta is told once what it waits for is done')
    await page.approve('LN-03')
    await page.toast('Approved LN-03. Marta is told')
    while (state.writes.length < 2) await sleep(20) // agent() takes no lock, as the CLI does: not while the page saves
    agent(dir, (x) => { for (const id of ['MP-04', 'LN-02', 'AP-02']) x.tasks.find((k) => k.id === id).state = 'done' })
    await page.chip('AP-03', 'Not sent')
    assert.equal(await t.evaluate(`document.querySelector('.card[data-id="AP-03"] .orca-chip').title`), 'Marta was not told: Marta is paused in Orca. It is tried every minute')
    if (shots) await page.shots(b, 'bot-not-sent')
    says({ ok: true, result: { message: { id: 'msg_1', to_handle: 'orca_session_id:c-1' } } })
    await page.chip('LN-03', 'Sent to Marta')
    await page.chip('AP-03', 'Sent to Marta')
    // The bot claims it and starts an agent of its own; nobody touches the page.
    for (const m of JSON.parse(readFileSync(registryOf(board), 'utf8')).messages) assert.equal((await cli(['claim', m.id, '--board', board])).code, 0)
    await page.chip('LN-03', 'Received by Marta')
    says({ ok: true, result: { worktree: { path: '/srv/code/narrow-screens' } } })
    assert.equal((await cli(['link', 'LN-03', '--workspace', 'narrow-screens', '--board', board])).code, 0)
    await page.chip('LN-03', 'Working')
    theirs.state = 'waiting'
    await page.chip('LN-03', 'Waiting')
    await t.evaluate(`document.querySelector('.card[data-id="LN-03"] .orca-chip').click()`)
    for (let i = 0; i < 50 && !state.worker.host.callsOf('terminal.focus').length; i++) await sleep(50)
    assert.deepEqual(state.worker.host.callsOf('terminal.focus'), [{ terminalId: 'term_9' }])
    await page.open('LN-03')
    await t.until(`document.querySelector('#panel .orca-links').textContent.includes('codex in narrow-screens is waiting')`, 'the panel says it')
    if (shots) await page.shots(b, 'bot-live')
    says({ ok: true, result: { message: { id: 'msg_1', to_handle: 'orca_session_id:c-1' } } })

    // What the person writes on a card, with the page's own buttons.
    agent(dir, (x) => { x.tasks.find((k) => k.id === 'AP-04').state = 'review'; Object.assign(x.tasks.find((k) => k.id === 'MP-03'), { state: 'doing', notes: [{ at: '2026-01-01T00:00:00Z', by: 'claude', text: 'Question: which map?' }] }) })
    await t.until(`document.querySelector('.card[data-id="AP-04"].s-review')`, 'to review')
    await page.open('MP-03')
    await page.note('This one')
    await page.toast('Replied to MP-03. Marta is told in a few seconds.')
    await page.open('AP-04')
    await t.evaluate(`[...document.querySelectorAll('#panel .now-actions button')].find((x) => x.textContent === 'Send back').click()`)
    await t.until(`document.querySelector('dialog[open] textarea')`, 'what to change')
    await t.evaluate(`document.querySelector('dialog[open] textarea').value = 'Not yet'; document.querySelector('dialog[open] button[value=ok]').click()`)
    await page.toast('Sent AP-04 back. Marta is told in a few seconds')
    await page.open('MP-02')
    await page.note('By the way')
    await page.toast('Note saved on MP-02. Marta is told in a few seconds.')
    const wrote = () => JSON.parse(readFileSync(registryOf(path.join(dir, 'kanvas.json')), 'utf8')).approvals.filter((a) => a.kind).map((a) => [a.task, a.kind])
    assert.deepEqual(wrote(), [['MP-03', 'reply'], ['AP-04', 'back'], ['MP-02', 'note']])
    assert.deepEqual([state.problems, state.refused], [[], []])
    await state.worker.deactivate()
  } finally {
    page?.stop()
    Object.assign(io, was)
    process.env.PATH = oldPath
    await b.close()
    for (const d of [dir, bin]) rmSync(d, { recursive: true, force: true })
  }
})

test('A note stays where it is written, and the header says who hears of it and lets the person choose', { skip, timeout: 90000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-ui-')), bin = mkdtempSync(path.join(tmpdir(), 'kanvas-fake-orca-')), oldPath = process.env.PATH
  writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(dir, 'kanvas.kanvas'), 'sample fixture launcher')
  const at = (min) => new Date(Date.now() - min * 60000).toISOString(), config = path.join(process.env.KANVAS_FOR_ORCA_HOME, 'approvals.json')
  agent(dir, (x) => {
    const set = (id, more) => Object.assign(x.tasks.find((t) => t.id === id), more)
    set('AP-02', { state: 'review', started: { by: 'claude', at: at(200) }, notes: [{ at: at(190), by: 'claude', text: 'Plan: read the route aloud' }, { at: at(120), by: 'claude', text: 'Turns are spoken 50 m before; tested on two trails.' }] })
    set('MP-03', { state: 'doing', started: { by: 'claude', at: at(100) }, notes: [{ at: at(90), by: 'claude', text: 'Plan: one file per region' }, { at: at(60), by: 'claude', text: 'Question: which map?' }] })
    // Text that looks like the settings is text.
    set('LN-03', { desc: 'bot: Marta <button type="button" id="orca-crew" onclick="chooseWho()">Marta</button>', bot: 'b-1' })
    Object.assign(x, { hears: { bot: { id: 'b-1', name: 'Marta' } } })
  })
  for (const name of ['orca', 'orca-ide']) {
    writeFileSync(path.join(bin, name), `#!/bin/sh
case "$1 $2" in
  "bot list") echo '{"ok":true,"result":{"bots":[{"id":"b-1","name":"Marta"},{"id":"b-2","name":"Otis","paused":true}]}}' ;;
  "automations show") echo '{"ok":true,"result":{"automation":{"bot":{"botId":"b-2"}}}}' ;;
  *) echo '{"ok":true,"result":{"message":{"id":"msg_1","to_handle":"orca_session_id:c-9"}}}' ;;
esac
`)
    chmodSync(path.join(bin, name), 0o755)
  }
  const b = await browser()
  let page
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`
  try {
    await b.send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false })
    const t = tools(b), state = await openPlugin(b, dir)
    page = crewTools(t, state)
    const crew = (text) => t.until(`document.querySelector('#orca-crew .orca-what')?.textContent === ${JSON.stringify(text)}`, `the header says ${text}`)
    const press = (text, where = '.orca-menu') => t.evaluate(`[...document.querySelector('${where}').querySelectorAll('button')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(text)})).click()`)
    const choices = async () => {
      await t.until(`document.querySelector('.orca-bots') && !document.querySelector('.orca-bots [role=status]')`, 'the bots')
      return t.evaluate(`[...document.querySelectorAll('.orca-menu button')].map((x) => (x.getAttribute('aria-checked') === 'true' ? '* ' : '') + x.innerText.replace(/\\s+/g, ' ').trim())`)
    }
    const quiet = () => t.evaluate(`document.querySelectorAll('.toast').forEach((x) => x.remove())`)
    const notes = () => t.evaluate(`[...document.querySelectorAll('#panel .notes .note-text')].map((x) => x.textContent.trim())`)
    const block = () => t.evaluate(`document.querySelector('#panel .now').innerText`)
    const foot = (id) => t.evaluate(`document.querySelector('.card[data-id="${id}"] .card-foot').innerText.replace(/\\s+/g, ' ')`)
    await t.until(`document.querySelectorAll('#cards .card').length > 5 && document.querySelector('#sync .label').textContent === 'Live'`, 'graph')
    await t.click('#zoom-fit')

    // Nobody, by default. The note stays in the list; the block and the card keep what is the agent's.
    await crew('Nobody')
    if (shots) await page.shots(b, 'header-nobody')
    assert.match(await foot('AP-02'), /claude · 2h ago/)
    assert.doesNotMatch(await foot('AP-02'), /You/)
    await page.open('AP-02')
    await page.note('Also on mute?')
    await page.toast('Note saved on AP-02. Nobody is told.')
    await t.until(`document.querySelector('#panel .notes')?.textContent.includes('Also on mute?')`, 'the note in the list')
    assert.deepEqual(await notes(), ['Plan: read the route aloud', 'Also on mute?'])
    assert.match(await block(), /Ready for your review[^]*claude · 2h ago[^]*Turns are spoken 50 m before/)
    assert.match(await foot('AP-02'), /claude · 2h ago.*You · now/)
    if (shots) await page.shots(b, 'review-note')
    // A question goes on in the block until it is answered; then it is in the list, above its answer.
    await page.open('MP-03')
    await t.until(`document.querySelector('#panel .now').innerText.includes('Waiting for your reply')`, 'the question')
    assert.deepEqual([await notes(), (await block()).includes('which map?')], [['Plan: one file per region'], true])
    await quiet()
    await page.note('The new one')
    await page.toast('Replied to MP-03. Nobody is told.')
    await t.until(`document.querySelector('#panel .notes').textContent.includes('The new one')`, 'the reply in the list')
    assert.deepEqual(await notes(), ['Plan: one file per region', 'Question: which map?', 'The new one'])
    assert.match(await foot('MP-03'), /claude · 1h ago.*You · now/)
    // Changes asked of a proposal stay in its block, and are the person's.
    assert.equal(state.asked.includes('bots.set'), false, 'nothing until the person chooses')

    // From that same message: a bot.
    await press('Choose who…', '#toasts')
    assert.deepEqual(await choices(), ['* Nobody', 'Marta', 'Otis paused'])
    await press('Marta')
    await page.toast('Marta hears what you do here from now on')
    await crew('Marta')
    await t.evaluate(`document.querySelector('#panel .p-back').click()`)
    if (shots) await page.shots(b, 'header-bot')
    await quiet()
    await page.open('MP-02')
    await page.note('By the way')
    await page.toast('Note saved on MP-02. Marta is told in a few seconds.')
    assert.equal(await t.evaluate(`document.querySelector('#toasts').textContent.includes('Choose who')`), false)

    // Nobody, said by the person: the notes after that say nothing.
    await t.evaluate(`document.querySelector('#panel .p-back').click()`)
    await quiet()
    await sleep(400) // the page takes a press this soon after its menu closed as the one that closed it
    await t.click('#orca-crew')
    assert.deepEqual(await choices(), ['Nobody', '* Marta', 'Otis paused'])
    if (shots) for (const [theme, width] of [['light', 1500], ['dark', 1500], ['light', 560], ['dark', 560]]) {
      await b.send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false })
      await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
      await sleep(500)
      if (!await t.evaluate(`!!document.querySelector('.orca-menu')`)) await t.click('#orca-crew')
      await choices()
      await t.shot(`chooser-${theme}-${width}`)
    }
    await press('Nobody')
    await crew('Nobody')
    await quiet()
    await page.open('MP-02')
    await page.note('And this')
    await t.until(`document.querySelector('#panel .notes').textContent.includes('And this')`, 'saved')
    await sleep(300)
    assert.equal(await t.evaluate(`document.querySelector('#toasts').textContent.includes('MP-02')`), false)

    // An automation hears the approvals; who hears the rest is another thing.
    writeFileSync(config, JSON.stringify({ version: 1, boards: [{ board: path.join(dir, 'kanvas.json'), automation: '11111111-2222-4333-8444-555555555555' }] }))
    await crew('Otis · approvals only')
    await t.evaluate(`document.querySelector('#panel .p-back').click()`)
    await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 700, y: 600 }) // away from the button: no tooltip
    if (shots) await page.shots(b, 'header-automation')
    await t.click('#orca-crew')
    assert.deepEqual(await choices(), ['* Nobody', 'Marta', 'Otis paused'])
    assert.match(await t.evaluate(`document.querySelector('.orca-menu').innerText`), /Otis hears what you approve here, through an Orca automation\. Who hears the rest: your notes, your replies and the cards you send back\?/i)
    if (shots) await t.shot('chooser-automation')
    await press('Marta')
    await crew('Otis + Marta')
    assert.deepEqual([state.problems, state.refused], [[], []])
    await state.worker.deactivate()
  } finally {
    page?.stop()
    process.env.PATH = oldPath
    rmSync(config, { force: true })
    await b.close()
    for (const d of [dir, bin]) rmSync(d, { recursive: true, force: true })
  }
})

test("The bot's chat, under it in the header's list: which one hears, and another one, searched among many", { skip, timeout: 120000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-ui-')), bin = mkdtempSync(path.join(tmpdir(), 'kanvas-fake-orca-')), oldPath = process.env.PATH, was = { ...io }
  const sent = path.join(bin, 'sent'), config = path.join(process.env.KANVAS_FOR_ORCA_HOME, 'approvals.json')
  writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(dir, 'kanvas.kanvas'), 'sample fixture launcher')
  const LONG = 'Trail closures after the storm, with the detours that the rangers agreed on and the signs that are still to be printed'
  const chats = [{ id: 'c-1', title: 'Spring release' }, { id: 'c-home', title: null, home: true }, { id: 'c-2', title: LONG }, { id: 'c-3', title: 'Señales y Refugios' }, ...Array.from({ length: 29 }, (_, i) => ({ id: `c-${i + 4}`, title: `Field notes, week ${29 - i}` }))]
  const says = (list) => writeFileSync(path.join(bin, 'chats'), JSON.stringify({ ok: true, result: { bot: 'Marta', chats: list.map((c) => ({ home: false, closed: false, lastAsked: 'words of a chat', ...c })) } }))
  says(chats)
  for (const name of ['orca', 'orca-ide']) {
    writeFileSync(path.join(bin, name), `#!/bin/sh
case "$1 $2" in
  "bot list") echo '{"ok":true,"result":{"bots":[{"id":"b-1","name":"Marta"},{"id":"b-2","name":"Otis"}${[...'ACDEFGHI'].map((x) => `,{"id":"b-${x}","name":"Bot ${x}"}`).join('')}]}}' ;;
  "bot chats") cat "${bin}/chats" ;;
  "automations show") echo '{"ok":true,"result":{"automation":{"bot":{"botId":"b-2"}}}}' ;;
  *) printf '%s ' "$@" | grep -o -- '--chat=[^ ]*' >> "${sent}" || echo none >> "${sent}"; echo '{"ok":true,"result":{"message":{"id":"msg_1","to_handle":"orca_session_id:c-new"}}}' ;;
esac
`)
    chmodSync(path.join(bin, name), 0o755)
  }
  const b = await browser({ bars: true })
  let page
  Object.assign(io, { delayMs: 200 })
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`
  try {
    const size = (width, height = 1000) => b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await size(1500)
    const t = tools(b), state = await openPlugin(b, dir)
    page = crewTools(t, state)
    const goes = async (n) => { for (let i = 0; i < 100 && !(existsSync(sent) && readFileSync(sent, 'utf8').trim().split('\n').length === n); i++) await sleep(50); return readFileSync(sent, 'utf8').trim().split('\n') }
    const row = `document.querySelector('.orca-chat > button')`
    const menu = async (label) => {
      if (await t.evaluate(`!!document.querySelector('.orca-menu')`)) await t.key('Escape', 'Escape', 27)
      await sleep(400) // as a person: the page ignores a press this soon after its menu closed
      await t.click('#orca-crew')
      await t.until(`${row}?.textContent === ${JSON.stringify(label)}`, label)
      assert.equal((await box()).inside, true, 'the menu grew inside the window')
    }
    const press = (text) => t.evaluate(`[...document.querySelectorAll('.orca-menu button')].find((x) => x.textContent === ${JSON.stringify(text)}).click()`)
    const open = async () => { await t.click('.orca-chat > button'); await t.until(`document.activeElement.type === 'search'`, 'the chats, ready to search') }
    const name = `(x) => (x.getAttribute('aria-checked') === 'true' ? '* ' : '') + x.textContent`
    const listed = () => t.evaluate(`[...document.querySelectorAll('.orca-models button:enabled')].map(${name})`)
    const fixed = () => t.evaluate(`[...document.querySelectorAll('.orca-menu > button')].filter((x) => x.getClientRects().length).map(${name})`)
    const find = async (text) => { await t.evaluate(`document.querySelector('.orca-menu input').select()`); await b.send('Input.insertText', { text }) }
    const arrow = (name) => t.key(name, name, { ArrowDown: 40, ArrowUp: 38, Enter: 13 }[name])
    const box = () => t.evaluate(`(() => { const m = document.querySelector('.orca-menu'), r = m.getBoundingClientRect(); return { w: m.offsetWidth, h: m.offsetHeight, inside: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && r.top >= 0, wide: m.scrollWidth > m.clientWidth } })()`)
    await t.until(`document.querySelector('#orca-crew .orca-what')?.textContent === 'Nobody' && document.querySelector('#sync .label').textContent === 'Live'`, 'the header')

    // Nobody: no chat to choose. A bot is one click, and starts one of this board.
    await t.click('#orca-crew')
    await t.until(`document.querySelectorAll('.orca-bots button').length === 11`, 'the bots')
    assert.equal(await t.evaluate(`!!${row}`), false)
    await press('Marta')
    await page.toast('Marta hears what you do here from now on')
    await menu('Chat: A new chat for this board')
    await open()
    assert.deepEqual([await fixed(), await listed()], [['* A new chat for this board', 'Home'], ['Spring release', LONG, ...chats.slice(3).map((c) => c.title)]])
    assert.equal(await t.evaluate(`document.querySelector('.orca-menu').textContent.includes('words of a chat')`), false)

    // One list scrolls, with its bar in sight; the rest is always there. A cut title is whole in its tooltip.
    const seen = () => t.evaluate(`(() => {
      const m = document.querySelector('.orca-menu'), l = m?.querySelector('.orca-models'), x = m?.querySelector('button[title^="Trail closures"]')?.querySelector('.orca-what')
      return l && { scroll: [...m.querySelectorAll('*'), m].filter((y) => ['auto', 'scroll'].includes(getComputedStyle(y).overflowY) && y.scrollHeight > y.clientHeight).map((y) => y.className), rows: Math.floor(l.clientHeight / 29), bar: l.offsetWidth - l.clientWidth, cut: x.scrollWidth > x.clientWidth, whole: x.closest('button').title, one: x.closest('button').offsetHeight, top: l.scrollTop, end: l.scrollTop + l.clientHeight >= l.scrollHeight - 1, menu: m.scrollTop, world: document.querySelector('#world').style.transform }
    })()`)
    const first = await seen(), wide = await box()
    assert.deepEqual([first.scroll, first.rows >= 9, first.bar > 10, first.cut, first.whole, first.one < 35, wide.inside, wide.wide], [['orca-models'], true, true, true, LONG, true, true, false], JSON.stringify({ first, wide }))
    // The wheel in it, also at both ends, closes nothing and moves nothing else; nor does its bar.
    const wheel = async (dy, n, sel = '.orca-models') => { const at = await t.center(sel); for (let i = 0; i < n; i++) { await b.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: 0, deltaY: dy }); await sleep(20) } await sleep(250); return seen() }
    const still = (x) => [x?.menu, x?.world]
    let at = await wheel(120, 15)
    assert.deepEqual([at?.end, ...still(at)], [true, 0, first.world])
    at = await wheel(-120, 18)
    assert.deepEqual([at?.top, ...still(at)], [0, 0, first.world])
    assert.deepEqual(still(await wheel(120, 3, '.orca-menu > button')), [0, first.world], 'over what does not scroll')
    const bar = await t.evaluate(`(() => { const r = document.querySelector('.orca-models').getBoundingClientRect(); return { x: r.right - 6, y: r.top + 28, end: r.bottom - 20 } })()`)
    await t.drag(bar, { x: bar.x, y: bar.end }, 6)
    at = await seen()
    assert.deepEqual([at?.end, ...still(at)], [true, 0, first.world], 'its bar, dragged')

    // The page looks again every few seconds, and draws the board and the header when something changed: the menu stays as it is.
    await t.evaluate(`document.querySelector('.orca-menu input').focus()`)
    await b.send('Input.insertText', { text: 'week' })
    await t.evaluate(`document.querySelector('.orca-models').scrollTop = 200`)
    agent(dir, (x) => { x.tasks.find((k) => k.id === 'MP-04').title += ', again' })
    await state.worker.request('bots.set', { board: 'ws1', bot: { id: 'b-2', name: 'Otis' } }, { panel: 'boards' })
    await t.until(`document.querySelector('#orca-crew .orca-what').textContent === 'Otis' && document.querySelector('#world').textContent.includes(', again')`, 'the board and the header drawn again')
    await sleep(6000) // one more look
    assert.deepEqual(await t.evaluate(`[document.querySelector('.orca-models').scrollTop, document.activeElement.value]`), [200, 'week'])
    await state.worker.request('bots.set', { board: 'ws1', bot: { id: 'b-1', name: 'Marta' }, chat: null }, { panel: 'boards' })

    // Searched by title, whatever the case and the accents. The menu keeps its size, and the two fixed ones stay.
    const size0 = await box()
    for (const [text, found] of [['SEÑALES y refugios', ['Señales y Refugios']], ['senales', ['Señales y Refugios']], ['week 2', chats.map((c) => c.title).filter((x) => x?.includes('week 2'))], ['lighthouse', []]]) {
      await find(text)
      assert.deepEqual([await listed(), (await fixed()).length, await box()], [found, 2, size0], text)
      assert.equal(await t.evaluate(`document.querySelector('.orca-models [role=status]')?.textContent ?? ''`), found.length ? '' : 'No chats match', text)
    }
    await arrow('Enter')
    assert.ok(await seen(), 'Enter with nothing found chooses nothing')
    // Arrows go over what is found, from the box and back to it; Escape closes.
    await find('senales')
    const on = () => t.evaluate(`document.activeElement.title || document.activeElement.type`)
    const went = []
    for (const k of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp']) { await arrow(k); went.push(await on()) }
    assert.deepEqual(went, ['Señales y Refugios', 'A new chat for this board', 'Home', 'search', 'Home'])
    await t.key('Escape', 'Escape', 27)
    assert.equal(await t.evaluate(`!!document.querySelector('.orca-menu')`), false)

    // In a low window, and in a narrow one, all of it is inside.
    for (const [width, height] of [[1500, 700], [1500, 430], [560, 700]]) {
      await size(width, height)
      await menu('Chat: A new chat for this board')
      await open()
      assert.deepEqual([(await box()).inside, (await seen()).scroll], [true, ['orca-models']], `${width} x ${height}`)
      await t.shot(`chats-low-${width}-${height}`)
    }
    await size(1500)
    await state.worker.request('bots.set', { board: 'ws1', bot: { id: 'b-1', name: 'Marta' }, chat: 'c-24' }, { panel: 'boards' })
    if (shots) for (const [theme, width] of [['light', 1500], ['dark', 1500], ['light', 560], ['dark', 560]]) {
      await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
      await size(width)
      await menu('Chat: Field notes, week 9')
      await t.shot(`chats-bots-${theme}-${width}`)
      await open()
      await t.shot(`chats-open-${theme}-${width}`)
      await find('week 1')
      await t.shot(`chats-search-${theme}-${width}`)
      await find('lighthouse')
      await t.shot(`chats-none-${theme}-${width}`)
    }
    await size(1500)
    await menu('Chat: Field notes, week 9')
    await open()
    assert.equal(await t.evaluate(`(() => { const l = document.querySelector('.orca-models'), x = l.querySelector('[aria-checked=true]'), a = l.getBoundingClientRect(), r = x.getBoundingClientRect(); return x.title === 'Field notes, week 9' && r.top >= a.top - 1 && r.bottom <= a.bottom + 1 })()`), true, 'the one in use, in sight')

    // One of them, then Home; each message goes to the one chosen.
    await find('CLOSURES after')
    await arrow('Enter')
    await page.toast(`Marta hears what you do here from now on, in “${LONG}”`)
    await page.open('MP-02')
    await page.note('First')
    assert.deepEqual(await goes(1), ['--chat=c-2'])
    await menu(`Chat: The chat of this board`) // Orca said it goes on under another id
    says([{ id: 'c-new', title: LONG }, ...chats])
    await menu(`Chat: ${LONG}`)
    await open()
    assert.deepEqual((await listed()).filter((x) => x.startsWith('*')), [`* ${LONG}`])
    await press('Home')
    await page.toast('Marta hears what you do here from now on, in “Home”')
    await page.open('MP-02')
    await page.note('Second')
    assert.deepEqual(await goes(2), ['--chat=c-2', 'none'], 'with no --chat, where Orca has the Home Chat now')

    // One that was closed: the list says it.
    await menu('Chat: Home')
    await open()
    await press('Spring release')
    await page.toast('in “Spring release”')
    says(chats.map((c) => (c.id === 'c-1' ? { ...c, closed: true } : c)))
    await menu('Chat: A new chat for this board')
    assert.match(await t.evaluate(`document.querySelector('.orca-chat').innerText`), /The chat it had was closed\. The next message starts a new one\./)
    if (shots) await t.shot('chats-closed')

    // With an automation it is only the chat for the rest.
    writeFileSync(config, JSON.stringify({ version: 1, boards: [{ board: path.join(dir, 'kanvas.json'), automation: '11111111-2222-4333-8444-555555555555' }] }))
    await t.until(`document.querySelector('#orca-crew .orca-what').textContent === 'Otis + Marta'`, 'the automation')
    await t.evaluate(`document.querySelector('.p-back')?.click()`)
    await menu('Chat for the rest: A new chat for this board')
    if (shots) await t.shot('chats-automation')
    assert.deepEqual([state.problems, state.refused], [[], []])
    await state.worker.deactivate()
  } finally {
    page?.stop()
    Object.assign(io, was)
    process.env.PATH = oldPath
    rmSync(config, { force: true })
    await b.close()
    for (const d of [dir, bin]) rmSync(d, { recursive: true, force: true })
  }
})

test('The header never cuts the name of who hears: the counters give up their labels first, then the search box closes', { skip, timeout: 90000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-ui-'))
  writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(SAMPLE))
  writeFileSync(path.join(dir, 'kanvas.kanvas'), 'sample fixture launcher')
  agent(dir, (x) => { x.title = 'trailhead-field-notes' })
  const b = await browser()
  try {
    const t = tools(b), state = await openPlugin(b, dir)
    const size = (width) => b.send('Emulation.setDeviceMetricsOverride', { width, height: 500, deviceScaleFactor: 1, mobile: false })
    await t.until(`document.querySelector('#sync .label').textContent === 'Live' && document.querySelector('#orca-crew')`, 'the header')
    // Orca's font is some 15% wider than the one here.
    await t.evaluate(`document.head.append(Object.assign(document.createElement('style'), { textContent: 'header.top * { letter-spacing: .075em }' })), 0`)
    // Who hears, as the worker would answer; the rest of the page is the real one.
    await t.evaluate(`{ const real = orca.plugin.request; orca.plugin.request = (name, ...more) => name === 'agent.state' ? Promise.resolve({ hears: window.__hears }) : real(name, ...more) }`)
    const seen = () => t.evaluate(`(() => {
      const cut = (x) => x.scrollWidth > x.clientWidth, top = document.querySelector('header.top'), shown = (s) => [...top.querySelectorAll(s)].some((x) => x.getClientRects().length)
      return { name: cut(top.querySelector('.orca-what')), title: cut(top.querySelector('.board-title .t')), page: top.scrollWidth > top.clientWidth, counters: shown('#chips'), labels: shown('.schip .lbl'), search: (top.querySelector('.search input').offsetWidth > 100) }
    })()`)
    const bot = (name) => ({ id: name, name })
    // The page keeps the counters' labels by a stronger rule while no YOLO chip takes their room.
    for (const yolo of ['yolo', '']) {
      if (!yolo) agent(dir, (x) => { for (const k of x.tasks) { delete k.yolo; delete k.yolo_before } })
      await t.until(`document.querySelector('#yolo-chip').hidden === ${!yolo}`, yolo || 'no YOLO')
      for (const [what, text, hears] of [['nobody', 'Nobody', { bot: null }], ['bot', 'Orchestrator', { bot: bot('Orchestrator') }], ['long-bot', 'Release Managers', { bot: bot('Release Managers') }],
        ['approvals-only', 'Orchestrator · approvals only', { bot: null, automation: 'Orchestrator' }], ['two', 'Orchestrator + Release Managers', { bot: bot('Release Managers'), automation: 'Orchestrator' }]]) {
        await size(1500)
        await t.evaluate(`window.__hears = ${JSON.stringify(hears)}; window.__orcaPost('agents', {})`)
        await t.until(`document.querySelector('#orca-crew .orca-what').textContent === ${JSON.stringify(text)}`, text)
        for (const width of [2400, 1678, 1500, 1200, 1100, 560]) for (const theme of ['light', 'dark']) {
          await size(width)
          await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
          await t.until(`innerWidth === ${width}`, 'the width')
          await sleep(50)
          const now = await seen(), at = `${what} at ${width}, ${theme}, ${yolo || 'no-yolo'}: ${JSON.stringify(now)}`
          assert.deepEqual([now.name, now.page], [false, false], at)
          if (width > 560) assert.equal(now.title, false, at)
          if (width > 1150 && now.labels) assert.equal(now.search, true, `the labels go first: ${at}`)
          if (width === 2400) assert.equal(now.labels, true, at)
          if (width >= 1500) assert.equal(now.counters, true, `without their labels the counters fit: ${at}`)
          if (width !== 2400 && width !== 1100) await t.shot(`fit-${what}${yolo ? '' : '-no-yolo'}-${theme}-${width}`, { x: 0, y: 0, width, height: 60, scale: 1 })
        }
      }
    }
    // The closed search box opens to be written in, and stays open while it filters.
    await size(1200)
    await t.until(`innerWidth === 1200 && document.querySelector('.search input').offsetWidth === 30`, 'the search box closed')
    await t.click('#search')
    assert.deepEqual([(await seen()).search, (await seen()).name], [true, false])
    assert.deepEqual([state.problems, state.refused], [[], []])
  } finally {
    await b.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// The listing screenshots: a clean sample project, nothing but what each view shows. Only with KANVAS_UI_SHOTS.
test('listing screenshots: Graph, Board, the board menu and New board', { skip: skip || !shots, timeout: 120000 }, async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'kanvas-shots-home-')), realHome = process.env.HOME
  process.env.HOME = home
  const project = (name, title, launcher) => {
    const dir = path.join(home, 'projects', name)
    mkdirSync(dir, { recursive: true })
    if (!title) return dir
    const sample = JSON.parse(readFileSync(SAMPLE, 'utf8'))
    sample.title = title
    writeFileSync(path.join(dir, 'kanvas.json'), JSON.stringify(sample, null, 2) + '\n')
    writeFileSync(path.join(dir, 'kanvas.kanvas'), launcher)
    return dir
  }
  const trail = project('trailhead', 'Trailhead', 'trailhead launcher'), wild = project('wildflowers', 'Wildflower survey', 'wildflowers launcher'), web = project('website')
  const row = (id, dir) => ({ id, kind: 'folder', name: path.basename(dir), path: dir, branch: null, hostId: 'local' })
  const results = { 'workspace.list': { workspaces: [row('trail', trail), row('wild', wild), row('web', web)], truncated: false }, 'workspace.readContext': { workspaceId: 'trail', branch: '', displayName: 'trailhead', terminals: [] } }
  const b = await browser()
  try {
    // The listing's 16:10 size, whatever room the headless window leaves.
    await b.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false })
    // The dark theme, as the page picks it on a dark system with no theme chosen.
    await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })
    const t = tools(b), state = await openPlugin(b, trail, { results, launcher: 'trailhead launcher' })
    const shot = async (name) => {
      mkdirSync(shots, { recursive: true })
      const { data } = await b.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'))
    }
    await t.until(`document.querySelectorAll('#cards .card').length > 5 && document.querySelector('#sync .label').textContent === 'Live'`, 'graph')
    assert.equal(await t.evaluate(`document.documentElement.dataset.theme`), 'dark')
    await t.click('#zoom-fit')
    await sleep(900)
    await shot('graph')
    await t.key('b', 'KeyB')
    await t.until(`!document.getElementById('board-view').hidden && document.querySelectorAll('#kanban .kcard').length > 5`, 'board view')
    await sleep(700)
    await shot('board')
    await t.key('g', 'KeyG')
    await t.until(`!document.getElementById('graph-view').hidden`, 'graph again')
    await sleep(700)
    await t.click('.board-title')
    await t.until(`document.querySelectorAll('.ctx-menu [role=menuitemradio]').length === 2`, 'board menu')
    await sleep(400)
    await shot('selector')
    await t.key('Escape', 'Escape', 27)
    await sleep(450)
    await t.click('.board-title')
    await t.until(`document.querySelector('.ctx-menu')`, 'board menu again')
    await t.evaluate(`[...document.querySelectorAll('.ctx-menu button')].find((x) => x.innerText.includes('New board')).click()`)
    await t.until(`document.activeElement?.matches('dialog[open] input[name=title]')`, 'New board dialog')
    await b.send('Input.insertText', { text: 'Website relaunch' })
    await sleep(400)
    await shot('new-board')
    await t.key('Escape', 'Escape', 27)
    assert.deepEqual(readdirSync(web), [], 'the dialog closed by Escape made nothing')
    // The Graph at the size of the editor in the cover's Orca window (tools/images.mjs), fitted whole.
    await b.send('Emulation.setDeviceMetricsOverride', { width: 1272, height: 834, deviceScaleFactor: 1, mobile: false })
    await sleep(450)
    await t.click('#zoom-fit')
    await sleep(900)
    await shot('cover-graph')
    assert.deepEqual(state.refused, [])
    assert.deepEqual(state.problems, [])
  } finally {
    await b.close()
    process.env.HOME = realHome
    rmSync(home, { recursive: true, force: true })
  }
})
