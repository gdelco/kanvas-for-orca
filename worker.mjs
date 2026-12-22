// Kanvas for Orca, the worker. It stands in for the HTTP API of `kanvas serve` (GET and PUT of the board with
// ETags, image upload), so the original Kanvas page keeps its own sync, conflict and retry logic. It reads and
// writes one board per workspace, kanvas.json at the workspace root, plus that board's kanvas-files/ images, with
// the same lock file and atomic replace as the Kanvas CLI, so the CLI, agents and this editor never lose a write.
// It also lists the boards of Orca, and makes a new board on request (README: "What it writes").
import { createHash, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { agents } from './agents.mjs'
import { auto } from './auto.mjs'
import { approvals, approvedBy, holdsPlace, isAsking, writeAtomic, wroteOn } from './approvals.mjs'
import { botOf, listChats } from './bots.mjs'
import { modelLists, stopTools } from './models.mjs'

export const BOARD = 'kanvas.json'
export const LAUNCHER = 'kanvas.kanvas'
const FILES_DIR = 'kanvas-files'
// Not 404, which the page reads as "board closed in the Kanvas server" and links to the server's board list.
const NO_BOARD = 'There is no kanvas.json at the root of this workspace. Make one with New board in the Kanvas panel, or run "kanvas init" there, then open Kanvas again'
// As in the Kanvas CLI.
const LOCK_TIMEOUT = 10000
const STALE_LOCK_AGE = 5000
const MAX_IMAGE = 10 * 1024 * 1024
// A board goes to the editor in one answer, which Orca limits to 1 MiB: this leaves room for the rest of the answer.
export const MAX_BOARD = 1024 * 1024 - 4096
const STATES = ['proposed', 'todo', 'doing', 'review', 'done']
const ID_RE = /^[A-Za-z][A-Za-z0-9]*-\d+$/
const PREFIX_RE = /^[A-Z][A-Z0-9]{0,5}$/
const FILE_REF_RE = /^kanvas-files\/([0-9a-f]{16})\.(png|jpg|gif|webp)$/
const TYPES = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
// Answers to the editor must stay under Orca's 1 MiB per message: images travel in base64 chunks of this many bytes.
export const CHUNK = 512 * 1024
const NONE = 'No Kanvas board yet. Open the Kanvas panel in the right sidebar and choose New board to make the first one'
const ITEM = { id: 'open', tone: 'neutral', tooltip: 'Kanvas: choose a board or make one' }
// The status bar count: a stat of each offered board this often, and the list of boards read again every LIST_MS.
// ponytail: polling, no watchers (they once ran out, EMFILE); a few stats every 3 s cost next to nothing.
export const COUNT_MS = 3000
const LIST_MS = 60000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const etagOf = (data) => `"${createHash('sha1').update(data).digest('hex').slice(0, 20)}"`
const fail = (code, message) => Object.assign(new Error(message), { code })

/** Problems that make the board unusable for the CLI: kanvas.py structural_errors(). */
export function structuralErrors(board) {
  const errors = [], seen = new Set(), groupIds = new Set()
  for (const g of board.groups) {
    if (!PREFIX_RE.test(g.id)) errors.push(`Group '${g.name}' has an invalid id '${g.id}'`)
    else if (groupIds.has(g.id)) errors.push(`Duplicate group id ${g.id}`)
    groupIds.add(g.id)
  }
  for (const t of board.tasks) {
    if (!ID_RE.test(t.id)) errors.push(`Invalid task id '${t.id}' (expected PREFIX-NN, e.g. DV-03)`)
    else if (seen.has(t.id.toUpperCase())) errors.push(`Duplicate task id ${t.id}`)
    seen.add(String(t.id).toUpperCase())
    if (!STATES.includes(t.state)) errors.push(`${t.id}: unknown state '${t.state}' (use one of ${STATES.join(', ')})`)
  }
  return errors
}

/** What waits for the human on a board, as the page's bell counts it (waitingIn in editor/kanvas.html): agents
 *  waiting for a reply (a task in progress whose last note, not the human's, starts with "Question:"), and tasks to
 *  review. ui.test.mjs checks both give the same on the sample board. */
export function waiting(board) {
  const tasks = Array.isArray(board?.tasks) ? board.tasks.filter((t) => t && typeof t === 'object') : []
  const asks = tasks.filter(isAsking).length
  return { asks, reviews: tasks.filter((t) => t.state === 'review').length }
}

/** The status bar item for what waits on the boards offered: `Kanvas · 3`, each board in the tooltip. */
export function countItem(counts) {
  const n = counts.reduce((s, c) => s + c.asks + c.reviews, 0)
  if (!n) return { ...ITEM, text: 'Kanvas' }
  const what = (c) => [c.asks && `${c.asks} waiting for your reply`, c.reviews && `${c.reviews} to review`].filter(Boolean).join(', ')
  const lines = counts.filter((c) => c.asks + c.reviews).map((c) => `${c.label}: ${what(c)}`)
  return { id: 'open', tone: 'neutral', text: `Kanvas · ${n}`, tooltip: `Kanvas: ${n} waiting for you (${lines.join('; ')})` }
}

/** kanvas.py locked(): a lock file next to the real board, broken when a crashed writer left it. */
async function locked(board, fn) {
  const lock = (await fs.realpath(board)) + '.lock'
  const deadline = Date.now() + LOCK_TIMEOUT
  for (;;) {
    try {
      await (await fs.open(lock, 'wx')).close()
      break
    } catch (e) {
      if (e.code !== 'EEXIST' && e.code !== 'EPERM') throw e
      try {
        if (Date.now() - (await fs.stat(lock)).mtimeMs > STALE_LOCK_AGE) { await fs.rm(lock, { force: true }); continue }
      } catch { /* gone meanwhile */ }
      if (Date.now() > deadline) throw fail('action_failed', `Board is busy (lock file ${lock}). Delete that file if no other kanvas process is running.`)
      await sleep(50)
    }
  }
  try { return await fn() } finally { await fs.rm(lock, { force: true }) }
}

const tooBig = (size) => ({ status: 413, error: `This board is ${(size / 1024 / 1024).toFixed(2)} MB, and Orca passes at most 1 MB to an editor. Use the Kanvas CLI or "kanvas serve" for it, or move finished tasks to another board` })

/** What the editor sends in parts, since Orca refuses a message over 64 KiB. They stay in memory until the request
 *  that names the upload takes them whole, so a part never reaches a file. One left halfway goes after `idleMs`. */
export function uploads(idleMs = 60000) {
  const open = new Map()
  const drop = (id) => { clearTimeout(open.get(id)?.timer); open.delete(id) }
  const refuse = (id, code, message) => { drop(id); throw fail(code, message) }
  const INTERRUPTED = 'What you sent did not arrive whole (Kanvas for Orca may have restarted); try again'
  return {
    add(id, at, data) {
      const up = open.get(id) ?? { parts: [], size: 0, timer: undefined }, part = Buffer.from(String(data ?? ''), 'base64')
      if (at !== up.size || !part.length) refuse(id, 'conflict', INTERRUPTED)
      if (up.size + part.length > MAX_IMAGE) refuse(id, 'invalid_params', `More than ${MAX_IMAGE / 1024 / 1024} MB cannot be sent`)
      if ([...open.values()].reduce((n, x) => n + x.size, part.length) > 4 * MAX_IMAGE) refuse(id, 'action_failed', 'Too much is being sent at once; try again in a minute')
      up.parts.push(part)
      up.size += part.length
      clearTimeout(up.timer)
      up.timer = setTimeout(drop, idleMs, id)
      up.timer.unref?.()
      open.set(id, up)
    },
    /** The whole upload, once. */
    take(id, size) {
      const up = open.get(id)
      if (!up || up.size !== size) refuse(id, 'conflict', INTERRUPTED)
      drop(id)
      return Buffer.concat(up.parts)
    },
  }
}

/** GET api/board. */
export async function readBoard(board, ifNoneMatch) {
  let data
  try { data = await fs.readFile(board) } catch { return { status: 503, error: NO_BOARD } }
  if (data.length > MAX_BOARD) return tooBig(data.length)
  const etag = etagOf(data)
  if (ifNoneMatch === etag) return { status: 304, etag }
  return { status: 200, etag, text: data.toString('utf8') }
}

/** PUT api/board: replaces the board only if it is still the version the page read (If-Match), else 409 with
 *  the current one, which the page replays its change on. The text is the page's serialize(), kanvas.py's format.
 *  `approve` are the tasks an explicit Approve of the page names; `approved` says which of them this very write
 *  moved from Proposed (on disk) to To do. `wrote` are those where a person wrote a note, and what each note is. */
export async function writeBoard(board, ifMatch, text, approve = [], wrote = []) {
  if (!ifMatch) return { status: 428, error: 'Expected If-Match with the ETag of the board this changes; load the board first' }
  let parsed
  try { parsed = JSON.parse(text) } catch (e) { return { status: 400, error: `Not valid JSON: ${e.message}` } }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tasks) || !Array.isArray(parsed.groups ?? [])) return { status: 400, error: 'Expected a board with its task list' }
  const errors = structuralErrors({ groups: parsed.groups ?? [], tasks: parsed.tasks })
  if (errors.length) return { status: 400, error: errors.join('; ') }
  const data = Buffer.from(text, 'utf8')
  if (data.length > MAX_BOARD) return tooBig(data.length)
  try {
    return await locked(board, async () => {
      const current = await fs.readFile(board)
      if (current.length > MAX_BOARD) return tooBig(current.length)
      const tag = etagOf(current)
      if (ifMatch !== tag) return { status: 409, etag: tag, text: current.toString('utf8') }
      if (!data.equals(current)) await writeAtomic(board, data)
      return { status: 200, etag: etagOf(data), text, approved: approvedBy(current, parsed, approve), wrote: wroteOn(current, parsed, wrote) }
    })
  } catch (e) {
    if (e.code === 'ENOENT') return { status: 503, error: NO_BOARD }
    return { status: 503, error: e.message }
  }
}

function imageType(d) {
  if (d.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png'
  if (d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff) return 'jpg'
  if (['GIF87a', 'GIF89a'].includes(d.subarray(0, 6).toString('latin1'))) return 'gif'
  if (d.subarray(0, 4).toString('latin1') === 'RIFF' && d.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp'
  return null
}
const imageName = (d) => `${createHash('sha256').update(d).digest('hex').slice(0, 16)}.${imageType(d)}`
const filesDir = async (board) => path.join(path.dirname(await fs.realpath(board)), FILES_DIR)

/** kanvas.py read_image(): only a regular file whose bytes match its name is read out. */
export async function readImage(board, ref) {
  const m = FILE_REF_RE.exec(String(ref))
  if (!m) return null
  const file = path.join(await filesDir(board), `${m[1]}.${m[2]}`)
  try {
    if (!(await fs.lstat(file)).isFile()) return null
    const data = await fs.readFile(file)
    return data.length <= MAX_IMAGE && imageType(data) && imageName(data) === `${m[1]}.${m[2]}` ? { data, type: TYPES[m[2]] } : null
  } catch { return null }
}

/** kanvas.py store_image(). */
export async function storeImage(board, data) {
  if (!imageType(data)) throw fail('invalid_params', 'Only PNG, JPEG, GIF and WebP images can be attached')
  if (data.length > MAX_IMAGE) throw fail('invalid_params', `The image is larger than ${MAX_IMAGE / 1024 / 1024} MB`)
  const name = imageName(data), ref = `${FILES_DIR}/${name}`
  if (!(await readImage(board, ref))) {
    const dir = await filesDir(board)
    await fs.mkdir(dir, { recursive: true })
    const tmp = path.join(dir, `${name}.${process.pid}-orca.tmp`)
    await fs.writeFile(tmp, data)
    await fs.rename(tmp, path.join(dir, name))
  }
  return ref
}

/** The name a person knows a board by: its title, else its folder's name. bridge.js has the same rule. */
export function humanName(board, folder) {
  const title = typeof board?.title === 'string' ? board.title.trim() : ''
  return title || folder
}

/** Which of the boards found are offered: one per project, so development worktrees of a project (a branch with
 *  the same committed board) do not show next to it; the project's own folder (its main checkout) wins, else they
 *  all stay, told apart by their names and folders, also copies with the same launcher text (board.locate tells
 *  their tabs apart). Among copies, the one whose launcher is oldest (`born`) is the original: it comes first and is
 *  the one counted; the others are marked `copy`. Only for order and counts, never for where anything is written. */
export function pickBoards(found, { roots }) {
  const byProject = new Map()
  for (const b of found) {
    const key = b.kind === 'worktree' && b.projectId ? b.projectId : b.id
    byProject.set(key, [...(byProject.get(key) || []), b])
  }
  const kept = [...byProject.entries()].flatMap(([project, list]) => {
    if (list.length < 2) return list
    const own = list.find((b) => b.path === roots.get(project))
    return own ? [own] : list
  })
  const age = (a, b) => a.born - b.born || a.path.localeCompare(b.path)
  const marked = kept.map((b) => {
    const original = kept.filter((x) => x.launcher === b.launcher).sort(age)[0]
    return original === b ? b : { ...b, copy: true, detail: `copy · ${b.detail}` }
  })
  return marked.sort((a, b) => a.label.localeCompare(b.label) || (a.copy ? 1 : 0) - (b.copy ? 1 : 0) || a.detail.localeCompare(b.detail))
}

/** A board title from the person: one line of at most 80 characters. */
export function boardTitle(text) {
  const title = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!title || title.length > 80 || /[\u0000-\u001f\u007f]/.test(title)) throw fail('invalid_params', 'A board name has 1 to 80 characters, on one line')
  return title
}

/** The launcher of a board: what every launcher says, then a line no other launcher has. */
export const launcherText = (title) => `Kanvas for Orca: open this file in Orca to see the board in kanvas.json next to it.
It holds no data. Its last line tells this board apart from others: keep it unique.
${title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 40) || 'kanvas'} ${randomBytes(8).toString('hex')}
`

/** Makes kanvas.json (in the Kanvas CLI's format for a new board) and its launcher in a folder that has neither;
 *  with `existing`, only the launcher next to the kanvas.json already there, which is not touched. Files are created
 *  exclusively ('wx'), which never follows a link nor replaces a file; a half-made board is undone. */
export async function createBoard(root, title, { existing = false } = {}) {
  const real = await fs.realpath(root)
  if (!(await fs.stat(real)).isDirectory()) throw fail('action_failed', 'The destination is not a folder')
  const files = [[LAUNCHER, launcherText(title)]]
  if (!existing) files.push([BOARD, JSON.stringify({ kanvas: 1, title, groups: [], tasks: [] }, null, 2) + '\n'])
  const made = []
  try {
    for (const [name, text] of files) {
      const file = path.join(real, name)
      const handle = await fs.open(file, 'wx')
      made.push(file)
      try { await handle.writeFile(text) } finally { await handle.close() }
    }
  } catch (e) {
    for (const file of made) await fs.rm(file, { force: true })
    throw e.code === 'EEXIST' ? fail('conflict', `That folder already has ${existing ? 'a kanvas.kanvas' : 'a kanvas.json or a kanvas.kanvas'}; nothing was changed`) : e
  }
}

/** A board file the editor can show: JSON with a task list, at most 4 MiB. Read only. */
async function readable(file) {
  try {
    const data = await fs.readFile(file)
    const board = data.length <= 4 * 1024 * 1024 ? JSON.parse(data.toString('utf8')) : null
    return board && typeof board === 'object' && Array.isArray(board.tasks) ? board : null
  } catch { return null }
}

let stopApprovals = null, counter = null
export function deactivate() { stopTools(); stopApprovals?.(); stopApprovals = null; clearInterval(counter); counter = null }

export default function activate(orca) {
  const call = (method, params) => orca.host.call(method, params)
  const localWorkspaces = async () => (await call('workspace.list')).workspaces.filter((w) => (!w.hostId || w.hostId === 'local') && path.isAbsolute(w.path))
  const projects = async () => (orca.host.has('project.list') ? (await call('project.list').catch(() => null))?.projects ?? [] : [])
  // The status bar item: an approval warning first, then what Open Kanvas last said went wrong, else the count.
  const NONE_NOTE = { tone: 'accent', tooltip: `Kanvas: ${NONE}` }
  let count = { ...ITEM, text: 'Kanvas' }, note = null, shown = null
  const paint = () => {
    const item = { ...count, ...(approved.item() ?? note ?? {}) }
    if (JSON.stringify(item) === shown) return
    shown = JSON.stringify(item)
    call('statusBar.update', item).catch(() => { shown = null })
  }
  const started = agents(orca, { projects, withdraw: (board, id) => approved.withdraw(board, id) })
  const autos = auto(orca, { started, approved: () => approved })
  const approved = approvals(orca, () => paint(), autos)
  stopApprovals = approved.stop

  // A board an editor or the selector can show: a local workspace with a valid launcher and a kanvas.json the page
  // can read. Read only; nothing is written while boards are looked for.
  async function entry(w) {
    if (!(await launcherOf(w.path))) return null
    const board = await readable(path.join(w.path, BOARD))
    if (!board) return null
    try {
      const launcher = await fs.readFile(path.join(w.path, LAUNCHER), 'utf8')
      const real = await fs.realpath(w.path)
      // When the launcher was made (else last changed, where the system does not say): orders copies of a board.
      const st = await fs.stat(path.join(w.path, LAUNCHER))
      return { id: w.id, kind: w.kind, projectId: w.projectId ?? null, path: w.path, real, launcher, born: st.birthtimeMs || st.mtimeMs,
        label: humanName(board, path.basename(real)), detail: `${w.name} · ${tilde(w.path)}` }
    } catch { return null }
  }
  // Every board to choose from: local workspaces of projects not hidden in Orca, then one per project (pickBoards).
  async function boards() {
    const [local, list] = await Promise.all([localWorkspaces(), projects()])
    const hidden = new Set(list.filter((p) => p.hidden).map((p) => p.id))
    const found = (await Promise.all(local.filter((w) => !hidden.has(w.projectId)).map(entry))).filter(Boolean)
    offered = pickBoards(found, { roots: new Map(list.map((p) => [p.id, p.path])) })
    listed = Date.now()
    return offered
  }

  // What waits for the person on the boards offered, kept in the status bar item even with no Kanvas tab open: each
  // board is read again only when its size or time changed.
  let offered = null, listed = 0
  const seen = new Map()
  async function recount() {
    const list = !offered || Date.now() - listed > LIST_MS ? await boards() : offered
    const counts = []
    // Copies of one board (the same launcher text, as in several worktrees of a branch) count once: the original.
    for (const b of list.filter((x) => !x.copy)) {
      const file = path.join(b.path, BOARD)
      const st = await fs.stat(file).catch(() => null)
      if (!st) continue
      const key = `${st.size}:${st.mtimeMs}:${st.ino}`
      let c = seen.get(file)
      if (c?.key !== key) {
        const board = await readable(file)
        c = { key, ...(board ? waiting(board) : { asks: 0, reviews: 0 }) }
        seen.set(file, c)
      }
      counts.push({ label: b.label, asks: c.asks, reviews: c.reviews })
    }
    count = countItem(counts)
    if (note === NONE_NOTE && list.length) note = null // a board was made since
    paint()
  }
  let counting = false
  const tick = () => {
    if (counting) return
    counting = true
    Promise.all([approved.look(), recount()].map((x) => x.catch(() => {}))).finally(() => { counting = false })
  }
  tick()
  counter = setInterval(tick, COUNT_MS)
  counter.unref?.()

  // Agents Orca starts in a terminal (Orca runs this hook for agent terminals only, not for its chat view), in a
  // worktree of a project with a board, write to that board, not to the worktree's own copy of
  // kanvas.json: the Kanvas CLI takes KANVAS_BOARD before the nearest kanvas.json. The board is the one at the
  // project's own folder as Orca lists it, never a path read from a repository or a board. The hook never refuses a
  // launch and never holds it long: with any doubt, an error or after 1.5 s, the launch goes on unchanged.
  // The hook names a workspace by Orca's own id, `<project id>::<path>`, while workspace.list gives most worktrees an
  // `identity:` id instead: both are accepted. Orca builds both from the same project id and git worktree path.
  async function projectBoard(workspaceId) {
    const [{ workspaces }, list] = await Promise.all([call('workspace.list'), projects()])
    const w = workspaces.find((x) => x.id === workspaceId || `${x.projectId}::${x.path}` === workspaceId)
    const p = w && list.find((x) => x.id === w.projectId)
    if (!p || (w.hostId && w.hostId !== 'local') || (p.hostId && p.hostId !== 'local') || !path.isAbsolute(w.path) || !path.isAbsolute(p.path)) return null
    if ((await fs.realpath(w.path)) === (await fs.realpath(p.path))) return null
    if (!(await launcherOf(p.path)) || !(await readable(path.join(p.path, BOARD)))) return null
    return path.join(p.path, BOARD)
  }
  // An agent started from a card gets that card's board, whatever project it works in.
  const agentBoard = async (workspaceId) => (await started.boardOf(workspaceId).catch(() => null)) ?? projectBoard(workspaceId)
  orca.hooks.on('agent.launch.before', async (event, next) => {
    if (event.workspaceKind !== 'worktree' || !event.workspaceId || event.env?.KANVAS_BOARD !== undefined) return
    let timer
    const board = await Promise.race([agentBoard(event.workspaceId).catch(() => null), new Promise((r) => { timer = setTimeout(r, 1500, null) })])
    clearTimeout(timer)
    if (!board) return
    orca.log(`agent launched in workspace ${event.workspaceId}: KANVAS_BOARD set to its card's or project's board`)
    return next({ ...event, env: { ...event.env, KANVAS_BOARD: board } })
  })

  // The board of a workspace Orca knows, on this computer, checked again on every read and write: the editor names
  // the workspace and the launcher text it was opened with, and that workspace must still have that launcher. No
  // path ever comes from the editor or from a document.
  async function workspaceRoot(input) {
    const workspaceId = input?.workspace
    if (typeof workspaceId !== 'string' || !workspaceId) throw fail('invalid_params', 'Expected the workspace of the board')
    if (typeof input?.launcher !== 'string') throw fail('invalid_params', 'Expected the text of the launcher')
    const { workspaces } = await call('workspace.list')
    const ws = workspaces.find((w) => w.id === workspaceId)
    if (!ws) throw fail('action_failed', 'This workspace is no longer open in Orca')
    if (ws.hostId && ws.hostId !== 'local') throw fail('action_failed', 'Kanvas for Orca opens boards on this computer only')
    if (!path.isAbsolute(ws.path)) throw fail('action_failed', 'This workspace has no folder on this computer')
    const now = await fs.readFile(path.join(ws.path, LAUNCHER), 'utf8').catch(() => null)
    if (now !== input.launcher) throw fail('conflict', `The ${LAUNCHER} of this tab changed or is gone; close the tab and open the board again`)
    return ws.path
  }
  const boardOf = async (input) => path.join(await workspaceRoot(input), BOARD)

  // The selector shown in the editor that "Open Kanvas" opens: a tab already open hears it as a post, a new one
  // finds it waiting when it asks for its board.
  let want = null
  // The board show() just asked Orca to open, so its new tab finds it among copies with the same launcher text,
  // wherever the focus is.
  let opening = null
  // The last board chosen, for "Open Kanvas" from a place without a board. ponytail: in memory, so a restart of
  // Orca forgets it.
  let last = null

  // Which board an editor shows. Orca never tells an editor its file, so the editor sends the text of the launcher
  // it opened (its document) and the worker picks the local workspace whose root holds a launcher with exactly that
  // text. The text is only compared, never used as a path. Launchers with the same text (a committed launcher in
  // several worktrees) go to the one just chosen in the selector or the panel, else to the focused workspace if it is
  // one of them; otherwise they are refused, never guessed.
  orca.panels.handle('board.locate', async (input, { panel }) => {
    if (typeof input?.launcher !== 'string') throw fail('invalid_params', 'Expected the text of the launcher')
    const local = await localWorkspaces()
    const texts = await Promise.all(local.map((w) => fs.readFile(path.join(w.path, LAUNCHER), 'utf8').catch(() => null)))
    const matches = local.filter((w, i) => texts[i] === input.launcher)
    const opened = (w) => {
      orca.log(`editor ${panel.id} opened the board of workspace ${w.id}`)
      const selector = !!want && want.workspace === w.id && Date.now() - want.at < 15000
      if (selector) want = null
      return { workspace: w.id, name: w.name, folder: path.basename(w.path), selector }
    }
    if (matches.length === 1) return opened(matches[0])
    if (!matches.length) throw fail('action_failed', `No workspace open in Orca has this ${LAUNCHER} at its root`)
    const chosen = opening && Date.now() - opening.at < 15000 && matches.find((w) => w.id === opening.workspace)
    if (chosen) { opening = null; return opened(chosen) }
    const ctx = await call('workspace.readContext').catch(() => null)
    const here = matches.find((w) => w.id === ctx?.workspaceId)
    if (here) return opened(here)
    throw fail('action_failed', `${matches.length} workspaces have this same ${LAUNCHER} (copies of one board: ${matches.map((w) => w.name).join(', ')}). Choose the one you want in the board menu or the Kanvas panel, or open this tab from its own workspace`)
  })
  orca.panels.handle('board.read', async (input) => readBoard(await boardOf(input), input?.ifNoneMatch ?? null))
  const sent = uploads()
  const taken = (input, panel) => sent.take(`${panel.id}:${input?.upload?.id}`, input?.upload?.size)
  orca.panels.handle('upload', async (input, { panel }) => { sent.add(`${panel.id}:${input?.id}`, input?.at, input?.data); return null })
  // The whole board at once, as `text`, or as an upload when it does not fit in a message.
  orca.panels.handle('board.write', async (input, { panel }) => {
    const text = input?.upload ? taken(input, panel).toString('utf8') : input?.text
    if (typeof text !== 'string') throw fail('invalid_params', 'Expected the board text')
    const board = await boardOf(input)
    const named = (list) => (Array.isArray(list) ? list.slice(0, 200) : [])
    const { approved: ids, wrote, ...reply } = await writeBoard(board, input.ifMatch ?? null, text, named(input.approve), named(input.wrote))
    if (reply.status === 200) {
      // A card whose agent was started from the board is not announced to an automation too.
      const has = ids.length ? await started.state(board).catch(() => ({})) : {}
      await approved.saved(board, text, ids.filter((id) => !has[id.toUpperCase()]?.live), wrote, panel.id)
      tick()
    }
    return reply
  })
  // Agents started from a card (agents.mjs). Only the dialog's confirmation in the editor asks for agent.start; the
  // approvals of a board where the person chose an agent for each card start theirs in approvals.mjs.
  orca.panels.handle('agent.options', async (input) => {
    const o = await started.options(await boardOf(input), input.workspace, input)
    return { ...o, projects: o.projects.map((p) => ({ ...p, path: tilde(p.path) })) }
  })
  const modelsOf = modelLists()
  orca.panels.handle('agent.models', (input) => modelsOf(input?.agent))
  orca.panels.handle('agent.start', async (input) => started.start(await boardOf(input), input))
  orca.panels.handle('agent.state', async (input) => autos.cards(await boardOf(input)))
  orca.panels.handle('agent.open', async (input) => started.open(await boardOf(input), input))
  orca.events.on('agent.status.changed', started.changed)
  orca.panels.handle('image.read', async (input) => {
    const img = await readImage(await boardOf(input), input?.ref)
    if (!img) return null
    const offset = Math.max(0, Number(input?.offset) || 0)
    return { type: img.type, size: img.data.length, data: img.data.subarray(offset, offset + CHUNK).toString('base64') }
  })
  orca.panels.handle('image.write', async (input, { panel }) => ({ path: await storeImage(await boardOf(input), taken(input, panel)) }))

  // The page's "/api/boards" of `kanvas serve`, and the panel's list: the boards to choose from. The editor's own
  // board is always there, even one not offered (a hidden project's), so the page never takes it for closed.
  orca.panels.handle('boards.list', async (input) => {
    const list = await boards()
    if (typeof input?.workspace === 'string' && !list.some((b) => b.id === input.workspace)) {
      const w = (await localWorkspaces()).find((x) => x.id === input.workspace)
      const own = w && (await entry(w))
      if (own) list.unshift(own)
    }
    return { boards: list.map((b) => ({ name: b.id, title: b.label, detail: b.detail })), manage: false }
  })

  // Shows a board in its own tab (each board keeps its tab, its edits and its sync), found again among the boards
  // offered right now: an id that is no longer one of them opens nothing.
  async function show(target, how) {
    last = target.id
    want = how === 'selector' ? { workspace: target.id, at: Date.now() } : null
    opening = { workspace: target.id, at: Date.now() }
    // As a click on it in the sidebar, which also leaves a bot's chat; then the launcher's tab, focused, new or not.
    await call('workspace.open', { workspaceId: target.id })
    await call('editor.open', { workspaceId: target.id, path: LAUNCHER })
    if (how === 'selector') orca.panels.post('selector', { workspace: target.id })
  }
  orca.panels.handle('board.open', async (input) => {
    const target = (await boards()).find((b) => b.id === input?.target)
    if (!target) throw fail('action_failed', 'That board is no longer one of the Kanvas boards in Orca')
    await show(target, 'board')
    return { opened: target.id }
  })

  // Where "New board" may put a board: a folder workspace, or a project's own folder (not a worktree, which goes
  // away with its branch), on this computer, in a project not hidden, without a launcher yet, and not one of Orca's
  // own folders (~/.orca). A folder that already has a readable kanvas.json (from `kanvas init`) is offered too:
  // then only the launcher is added, and the board is opened as it is.
  async function destinations() {
    const [local, list] = await Promise.all([localWorkspaces(), projects()])
    const hidden = new Set(list.filter((p) => p.hidden).map((p) => p.id))
    const roots = new Map(list.map((p) => [p.path, p.name]))
    const orcaOwn = path.join(os.homedir(), '.orca')
    const free = await Promise.all(local.map(async (w) => {
      if (hidden.has(w.projectId) || (w.kind === 'worktree' && !roots.has(w.path))) return null
      try { if (!(await fs.stat(w.path)).isDirectory() || holds(orcaOwn, await fs.realpath(w.path))) return null } catch { return null }
      const has = async (name) => fs.lstat(path.join(w.path, name)).then(() => true, () => false)
      if (await has(LAUNCHER)) return null
      let existing = null
      if (await has(BOARD)) {
        const board = (await launcherOf(w.path, [BOARD])) && (await readable(path.join(w.path, BOARD)))
        if (!board) return null
        existing = humanName(board, path.basename(w.path))
      }
      return { workspace: w.id, label: (w.kind === 'worktree' && roots.get(w.path)) || w.name, path: tilde(w.path), root: w.path, existing }
    }))
    return free.filter(Boolean).sort((a, b) => a.label.localeCompare(b.label))
  }
  orca.panels.handle('board.destinations', async () => (await destinations()).map(({ root, ...d }) => d))
  orca.panels.handle('board.create', async (input) => {
    const dest = (await destinations()).find((d) => d.workspace === input?.dest)
    if (!dest) throw fail('action_failed', 'That folder is no longer free for a board; choose another')
    const title = dest.existing ?? boardTitle(input?.title)
    await createBoard(dest.root, title, { existing: !!dest.existing })
    orca.log(`${dest.existing ? 'added a launcher for the board' : 'made a new board'} in workspace ${dest.workspace}`)
    const made = (await boards()).find((b) => b.id === dest.workspace)
    if (made) await show(made, 'board')
    return { workspace: dest.workspace }
  })

  // The panel's section on agent approvals: whether they are on, and the command an agent runs.
  orca.panels.handle('approvals.status', () => approved.status())

  // Its section on who works on each board (auto.mjs), and the same on the board itself: an editor asks and changes that of its
  // own board only, and it does so only when the person presses Save or Pause there. Nothing written in a board, a card or a
  // repository gets here.
  const inPanel = (panel) => panel.contributionId === 'boards'
  const chosenBoard = async (input, panel) => {
    if (!inPanel(panel)) return { id: input?.workspace, file: await fs.realpath(await boardOf(input)) }
    const b = (await boards()).find((x) => x.id === input?.board)
    if (!b) throw fail('action_failed', 'That board is no longer one of the Kanvas boards in Orca')
    return { ...b, file: await fs.realpath(path.join(b.path, BOARD)) }
  }
  orca.panels.handle('auto.boards', async (input, { panel }) => {
    if (!inPanel(panel)) {
      const { settings, automation, hold } = await approved.now((await chosenBoard(input, panel)).file)
      return [{ automation: !!automation, settings, hold }]
    }
    return Promise.all((await boards()).map(async (b) => {
      const file = await fs.realpath(path.join(b.path, BOARD))
      const [{ settings, automation, hold }, { auto: _, ...cards }, board] = await Promise.all([approved.now(file), autos.cards(file), readable(file)])
      // What happens now, and what could not start while its card still waits for an agent.
      const todo = new Set(board?.tasks.filter((t) => t.state === 'todo').map((t) => t.id.toUpperCase()))
      const rows = Object.entries(cards).filter(([id, c]) => holdsPlace(c) || c.how || ['queued', 'unsent', 'sent', 'received'].includes(c.state) || (['stopped', 'failed', 'lost'].includes(c.state) && todo.has(id)))
      return { board: b.id, title: b.label, detail: b.detail, automation: !!automation, settings, hold, cards: rows.map(([id, { state, agent, why, how, error }]) => ({ id, state, agent, why: why ?? how ?? error ?? null })) }
    }))
  })
  orca.panels.handle('auto.choices', async (input, { panel }) => {
    const o = await started.choices((await chosenBoard(input, panel)).id)
    return { ...o, projects: o.projects.map((p) => ({ ...p, path: tilde(p.path) })) }
  })
  // The bots of the person, with a `bot` also its chats, and the bot of the automation of that board in approvals.json.
  orca.panels.handle('auto.bots', async (input, { panel }) => {
    const bots = await autos.bots(), bot = bots.find((b) => b.id === input?.bot)
    const automation = !inPanel(panel) || input?.board ? (await approved.now((await chosenBoard(input, panel)).file)).automation : null
    return { bots, chats: bot ? await listChats(bot.id) : [], automation: automation && await botOf(automation).catch(() => null) }
  })
  orca.panels.handle('auto.set', async (input, { panel }) => {
    const { board, ...theirs } = input ?? {}, { workspace, launcher, ...own } = input ?? {}
    await autos.set((await chosenBoard(input, panel)).file, inPanel(panel) ? theirs : own)
    return null
  })

  // "Open Kanvas", from the palette or the status bar item: opens a board with its selector open, wherever the
  // focus is (a bot's chat, another project, no workspace): the focused workspace's board if it is one offered,
  // else the last one chosen, else the first. With no board yet, it says where to make one. Orca shows neither a
  // command's result nor its error from the status bar, so the outcome also goes to the item's tooltip.
  async function openBoard() {
    const list = await boards()
    const ctx = await call('workspace.readContext').catch(() => null)
    // A copy of a board chosen last gives way to its original here; a tab of the copy stays as it is.
    const chosen = list.find((b) => b.id === last)
    const again = chosen?.copy ? list.find((b) => !b.copy && b.launcher === chosen.launcher) ?? chosen : chosen
    const ways = { 'focused workspace': (b) => b.id === ctx?.workspaceId, 'last chosen': (b) => b === again, 'first board': () => true }
    const via = Object.keys(ways).find((why) => list.some(ways[why]))
    const target = via && list.find(ways[via])
    if (!target) return null
    await show(target, 'selector')
    orca.log(`Open Kanvas: ${via}, selector open`)
    return `Kanvas: ${target.label}`
  }
  const runOpen = async () => {
    // The click also retries an approval notice that did not get through, whatever happens to the opening.
    approved.retry()
    try {
      const done = await openBoard()
      note = done ? null : NONE_NOTE
      paint()
      return done ?? NONE
    } catch (e) {
      orca.log(`Open Kanvas failed: ${e.code ?? 'error'}: ${e.message}`)
      note = { tone: 'warning', tooltip: `Kanvas could not open: ${e.message}. Click to try again; details in the plugin logs` }
      paint()
      throw e
    }
  }
  orca.commands.register('open', runOpen)
}

const tilde = (p) => (holds(os.homedir(), p) ? path.join('~', path.relative(os.homedir(), p)) : p)

/** Whether folder holds (or is) the path inside. */
const holds = (folder, inside) => { const r = path.relative(folder, inside); return !r.startsWith('..') && !path.isAbsolute(r) }

/** A workspace's own board: regular files (by default kanvas.kanvas and kanvas.json) really inside its root (no
 *  link out of it), so editor.open gets a relative path that stays in the workspace. */
async function launcherOf(root, names = [LAUNCHER, BOARD]) {
  try {
    const real = await fs.realpath(root)
    for (const name of names) {
      const file = await fs.realpath(path.join(root, name))
      if (!holds(real, file) || !(await fs.stat(file)).isFile()) return false
    }
    return true
  } catch { return false }
}
