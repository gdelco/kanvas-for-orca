// Optional agent approvals. OFF unless the person who uses this computer writes a local config file (see
// docs/agents.md); nothing in a repository, a board or a card can turn it on or choose where a notice goes.
//
// When on for a board, an explicit Approve in the Kanvas editor (the Approve button or A key, Approve all, Approve N)
// is recorded in a local registry outside the project. Once the approved cards are ready by the CLI's rule (To do,
// every dependency done) the worker starts the Orca automation that the config names for that board, with the
// official `orca` CLI and fixed arguments. The run carries nothing from the board: the agent reads the registry
// with `node approvals.mjs pending --board <kanvas.json>` and claims each notice once with `claim`, which checks
// every card again.
//
// On a board without an automation, the person can choose "An agent for each card" in the Kanvas panel instead (auto.mjs).
// Its approvals (`auto`) go in the same registry and pass the same checks, but no notice is made: this worker
// starts an agent on each card itself, a few at once, and the rest wait in the order they were approved.
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs, realpathSync, unwatchFile, watch, watchFile } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const BOARD = 'kanvas.json'
export const ID_RE = /^[A-Za-z][A-Za-z0-9]*-\d+$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Names the official Orca CLI goes by; any other program is refused.
const CLI_NAMES = process.platform === 'win32' ? ['orca.exe', 'orca-ide.exe'] : ['orca', 'orca-ide']
// Longer than the page's Undo toast (5 s), so an approval undone from it is never announced.
const DEFAULT_DELAY_S = 8
const RETRY_MS = 60000
// When the folder cannot be watched (fs.watch throws or fails later, e.g. EMFILE once the inotify limits are
// reached), the configured board alone is checked by its stat at this pace instead.
export const POLL_MS = 2000
// The file watchers in use, and how long an approval waits when it starts an agent by itself; tests replace them.
export const io = { watch, watchFile, unwatchFile, delayMs: DEFAULT_DELAY_S * 1000 }
// Why agents that start by themselves wait, on a whole board.
const PAUSED = 'agents are paused on this board, in the Kanvas panel'
const BROKEN = 'approvals.json is not valid, so nobody knows if this board has an automation; correct it'

/** Where the config and the registries live: a folder of this computer's user, never a project's. The variable
 *  is only for tests and for people who keep their dotfiles elsewhere. */
export const homeDir = () => process.env.KANVAS_FOR_ORCA_HOME || path.join(os.homedir(), '.kanvas-for-orca')
export const configFile = () => path.join(homeDir(), 'approvals.json')
const stateDir = (board) => path.join(homeDir(), 'state', createHash('sha256').update(board).digest('hex').slice(0, 16))
export const registryOf = (board) => path.join(stateDir(board), 'registry.json')
export const claimOf = (board, id) => path.join(stateDir(board), 'claimed', id)
export const RECEIVER = fileURLToPath(import.meta.url)
/** The path to give agents: a copy of this file in the config folder, which stays put across versions of the plugin
 *  (Orca installs each version in a folder of its own). */
export const receiverFile = () => path.join(homeDir(), 'approvals.mjs')

/** Keeps the copy at receiverFile() the same as this file, only once approvals are configured (the config file
 *  exists): with none, nothing is written. Called when the worker starts (also after an update) and with each look
 *  at the config. */
export async function keepReceiver() {
  if (!(await exists(configFile()))) return false
  const mine = await fs.readFile(RECEIVER)
  const theirs = await fs.readFile(receiverFile()).catch(() => null)
  if (theirs?.equals(mine)) return false
  await writeAtomic(receiverFile(), mine)
  return true
}

/** Approvals not acted on yet. */
const open = (a) => a.status === 'pending' || a.status === 'waiting'
/** Whether an agent in this state counts for the limit of a board. One that finished its turn does not. */
export const holdsPlace = (state) => ['starting', 'working', 'waiting', 'blocked', 'open', 'unknown'].includes(state)
const exists = (file) => fs.access(file).then(() => true, () => false)
export const findTask = (board, id) => board.tasks.find((t) => String(t.id).toUpperCase() === String(id).toUpperCase())
// What the human approved: a later change of title or description is a change of scope, which needs a new look.
const CHANGED = 'title or description changed since the approval'
const scopeOf = (t) => createHash('sha256').update(JSON.stringify([t.title ?? '', t.desc ?? ''])).digest('hex').slice(0, 16)

/** Replaces a file in one step: a reader sees the old bytes or the new ones, never half. */
export async function writeAtomic(file, data) {
  const real = await fs.realpath(file).catch(() => file)
  const tmp = `${real}.${process.pid}-orca.tmp`
  try { await fs.writeFile(tmp, data); await fs.rename(tmp, real) } catch (e) { await fs.rm(tmp, { force: true }); throw e }
}

/** The local config, checked strictly so a typo never half-enables anything. null: no file, approvals are off.
 *  { error }: unusable, approvals are off and the reason is shown. Else { boards, cli, delayMs, paused }. */
export async function readConfig() {
  let text
  try { text = await fs.readFile(configFile(), 'utf8') } catch (e) { return e.code === 'ENOENT' ? null : { error: e.message } }
  try { return await parseConfig(JSON.parse(text)) } catch (e) { return { error: `${configFile()}: ${e.message}` } }
}

export async function parseConfig(raw) {
  const only = (obj, keys, where) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${where} must be an object`)
    const extra = Object.keys(obj).filter((k) => !keys.includes(k))
    if (extra.length) throw new Error(`${where} has unknown keys: ${extra.join(', ')}`)
  }
  only(raw, ['version', 'boards', 'orcaCli', 'delaySeconds', 'paused'], 'the config')
  if (raw.version !== 1) throw new Error('version must be 1')
  if (!Array.isArray(raw.boards) || raw.boards.length > 64) throw new Error('boards must be a list of at most 64 boards')
  if (raw.paused !== undefined && typeof raw.paused !== 'boolean') throw new Error('paused must be true or false')
  const delay = raw.delaySeconds ?? DEFAULT_DELAY_S
  if (typeof delay !== 'number' || !(delay >= 6 && delay <= 600)) throw new Error('delaySeconds must be a number from 6 to 600')
  let cli = null
  if (raw.orcaCli !== undefined) {
    if (typeof raw.orcaCli !== 'string' || !path.isAbsolute(raw.orcaCli) || !CLI_NAMES.includes(path.basename(raw.orcaCli))) throw new Error(`orcaCli must be an absolute path to ${CLI_NAMES.join(' or ')}`)
    cli = raw.orcaCli
  }
  const boards = []
  for (const [i, b] of raw.boards.entries()) {
    only(b, ['board', 'automation', 'label'], `boards[${i}]`)
    if (typeof b.board !== 'string' || !path.isAbsolute(b.board) || path.basename(b.board) !== BOARD) throw new Error(`boards[${i}].board must be the absolute path of a ${BOARD}`)
    if (typeof b.automation !== 'string' || !UUID_RE.test(b.automation)) throw new Error(`boards[${i}].automation must be the full id (UUID) of an Orca automation`)
    if (b.label !== undefined && typeof b.label !== 'string') throw new Error(`boards[${i}].label must be text`)
    const real = await fs.realpath(b.board).catch(() => null)
    if (!real) throw new Error(`boards[${i}].board: ${b.board} does not exist`)
    if (boards.some((x) => x.board === real)) throw new Error(`boards[${i}].board is listed twice`)
    boards.push({ board: real, automation: b.automation.toLowerCase() })
  }
  return { boards, cli, delayMs: delay * 1000, paused: raw.paused === true }
}

/** The config entry for a board file, if approvals are on for it now. */
export async function entryFor(board, config) {
  const cfg = config === undefined ? await readConfig() : config
  if (!cfg || cfg.error || cfg.paused) return null
  const real = await fs.realpath(board).catch(() => null)
  const hit = real && cfg.boards.find((b) => b.board === real)
  return hit ? { ...hit, cli: cfg.cli, delayMs: cfg.delayMs, retryMs: RETRY_MS } : null
}

/** Which of `ids` went from Proposed in `before` (the bytes on disk) to To do in `after` (the board written). */
export function approvedBy(before, after, ids) {
  let was
  try { was = JSON.parse(before.toString('utf8')) } catch { return [] }
  if (!Array.isArray(was?.tasks) || !Array.isArray(ids)) return []
  return [...new Set(ids.filter((id) => typeof id === 'string' && ID_RE.test(id))
    .map((id) => [findTask(was, id), findTask(after, id)])
    .filter(([a, z]) => a?.state === 'proposed' && z?.state === 'todo').map(([, z]) => z.id))]
}

/** The rule of `kanvas ready`: a task is ready when it is To do and every dependency is done (a missing one counts
 *  as not done); a To do task waiting on others is blocked. */
export function readiness(board, id) {
  const t = findTask(board, id)
  if (!t) return { state: 'missing' }
  const state = t.state ?? 'todo'
  if (state !== 'todo') return { state }
  const unmet = (t.deps || []).filter((d) => findTask(board, d)?.state !== 'done')
  return unmet.length ? { state: 'blocked', unmet } : { state: 'ready' }
}

async function loadRegistry(board) {
  let text
  try { text = await fs.readFile(registryOf(board), 'utf8') } catch (e) { if (e.code === 'ENOENT') return null; throw e }
  const reg = JSON.parse(text) // a damaged registry stops everything (and says so) rather than being overwritten
  if (reg?.version !== 1 || reg.board !== board || !Array.isArray(reg.approvals) || !Array.isArray(reg.notices)) throw new Error(`${registryOf(board)} is not the approval registry of ${board}`)
  return reg
}
async function saveRegistry(board, reg) {
  await fs.mkdir(stateDir(board), { recursive: true, mode: 0o700 })
  await writeAtomic(registryOf(board), JSON.stringify(reg, null, 2) + '\n')
}

/** The first of these programs on PATH, or null. */
export async function onPath(names) {
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter((d) => path.isAbsolute(d))) {
    for (const n of names) if (await runnable(path.join(dir, n))) return path.join(dir, n)
  }
  return null
}
const runnable = async (file) => {
  try { if (!(await fs.stat(file)).isFile()) return false; await fs.access(file, fs.constants.X_OK); return true } catch { return false }
}

/** The configured `orcaCli`, else `orca` or `orca-ide` from PATH. */
export async function findCli(entry, names = CLI_NAMES) {
  const file = entry.cli ? (await runnable(entry.cli)) && entry.cli : await onPath(names)
  if (file) return file
  throw new Error(entry.cli ? `${entry.cli} is not an executable file` : `the orca CLI (${names.join(' or ')}) is not on PATH; set orcaCli in ${configFile()}`)
}

/** The one way out: `orca automations run --id <automation> --json`. Starts a run of the automation the config
 *  names; nothing from the board goes with it. */
export async function runAutomation(entry) {
  if (!UUID_RE.test(entry.automation)) throw new Error('refused: the automation id is not valid')
  const result = await runCli(await findCli(entry), ['automations', 'run', '--id', entry.automation, '--json'], 60000)
  return { run: result?.runId ?? result?.run?.id ?? null, status: result?.run?.status ?? null }
}

/** Runs the Orca CLI, with no shell and a small environment of its own; its `result`, or why not: Orca's `code` for it,
 *  or none when the CLI ended without an answer. */
export function runCli(cli, args, timeout) {
  const keep = ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'XDG_RUNTIME_DIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP']
  const env = Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]))
  return new Promise((resolve, reject) => execFile(cli, args, { env, timeout, maxBuffer: 1 << 20, windowsHide: true }, (err, stdout, stderr) => {
    let out = null
    try { out = JSON.parse(stdout) } catch { /* not JSON */ }
    if (!err && out?.ok) return resolve(out.result)
    reject(Object.assign(new Error(String(out?.error?.message || stderr || err?.message || 'no answer from the orca CLI').trim().split('\n')[0].slice(0, 300)), { code: out?.error?.code, data: out?.error?.data }))
  }))
}

/** A notice the agent may act on: in this board's registry, well formed, each card backed by its approval, and
 *  not claimed. */
async function claimable(board, reg, n) {
  return UUID_RE.test(String(n?.id)) && ['sending', 'sent', 'failed'].includes(n.status)
    && Array.isArray(n.tasks) && n.tasks.length > 0 && n.tasks.every((id) => typeof id === 'string' && ID_RE.test(id))
    && n.tasks.every((id) => reg.approvals.some((a) => a.notice === n.id && String(a.task).toUpperCase() === id.toUpperCase()))
    && !(await exists(claimOf(board, n.id)))
}

/** `pending`: the notices of a configured board that the agent may claim now; [] when none. Reads only. */
export async function pending(entry) {
  const reg = await loadRegistry(entry.board)
  if (!reg) return []
  const out = []
  for (const n of reg.notices) if (await claimable(entry.board, reg, n)) out.push(n.id)
  return out
}

/** `claim <notice>`: claims a notice once (a file made exclusively) and checks each of its cards again. Its cards
 *  are those the registry holds, never anything from the caller; only those ready now are returned. */
export async function claim(entry, id) {
  if (!UUID_RE.test(String(id))) return { code: 2, ok: false, error: 'not a notice id' }
  const board = entry.board
  const reg = await loadRegistry(board)
  const notice = reg?.notices.find((n) => n.id === id)
  if (!notice) return { code: 2, ok: false, error: `no notice ${id} for ${board}: do nothing` }
  if (await exists(claimOf(board, id))) return { code: 3, ok: false, error: `notice ${id} was already claimed: do nothing` }
  if (!(await claimable(board, reg, notice))) return { code: 2, ok: false, error: `notice ${id} is not a valid notice of ${board}: do nothing` }
  const file = claimOf(board, id)
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  let handle
  try { handle = await fs.open(file, 'wx') } catch (e) {
    if (e.code !== 'EEXIST') throw e
    return { code: 3, ok: false, error: `notice ${id} was already claimed: do nothing` }
  }
  try {
    // Read again now that the claim exists: a card started from the board meanwhile (withdraw) is no longer this one's.
    const { approvals: latest } = await loadRegistry(board)
    const now = JSON.parse(await fs.readFile(board, 'utf8'))
    const ready = [], skipped = []
    for (const tid of notice.tasks) {
      const t = findTask(now, tid), r = readiness(now, tid), a = latest.find((x) => x.notice === id && x.task.toUpperCase() === tid.toUpperCase())
      const why = !t ? 'deleted' : a?.status === 'dropped' ? a.reason : !a || scopeOf(t) !== a.scope ? CHANGED
        : r.state !== 'ready' ? (r.state === 'blocked' ? `blocked by ${r.unmet.join(', ')}` : `state is ${r.state}`) : null
      if (why) skipped.push({ id: tid, why }); else ready.push(t.id)
    }
    const result = { ok: true, notice: id, board, approvedAt: notice.at, ready, skipped,
      scope: 'Only these cards, and only what each one describes. The approval does not cover other cards, merges, deploys, production or any other external action unless the human says so separately.' }
    await handle.writeFile(JSON.stringify({ at: new Date().toISOString(), ...result }, null, 2) + '\n')
    return { code: 0, ...result }
  } finally { await handle.close() }
}

/** A person starts an agent on this card from the board: its approvals not yet claimed end here, so no automation
 *  picks it up too. Returns when an automation's agent already claimed it and may be about to start it (no other one
 *  should start then), else null. An agent's note after the claim, or a new approval, shows that claim is over. */
async function withdraw(board, id) {
  const reg = await loadRegistry(board)
  const mine = reg?.approvals.filter((a) => String(a.task).toUpperCase() === id.toUpperCase()) ?? []
  if (!mine.length) return null
  const last = mine.at(-1), before = JSON.stringify(reg)
  for (const a of mine) {
    if (!['pending', 'waiting', 'noticed', 'failed'].includes(a.status) || (a.notice && await exists(claimOf(board, a.notice)))) continue
    // No scope: receivers from before 1.2.0, which some automations still name, skip the card too.
    Object.assign(a, { status: 'dropped', reason: 'an agent was started from the card', scope: null })
    delete a.waitingOn
    delete a.error
  }
  for (const n of reg.notices) {
    if (['sending', 'sent', 'failed'].includes(n.status) && reg.approvals.every((a) => a.notice !== n.id || a.status === 'dropped')) n.status = 'dropped'
  }
  if (JSON.stringify(reg) !== before) await saveRegistry(board, reg)
  // Looked at after saving: a claim made since reads the registry as it is now, and leaves this card.
  if (!last.notice || !(await exists(claimOf(board, last.notice)))) return null
  const taken = await fs.readFile(claimOf(board, last.notice), 'utf8').then(JSON.parse).catch(() => ({ at: null }))
  if (taken.ready && !taken.ready.some((x) => x.toUpperCase() === id.toUpperCase())) return null
  const notes = findTask(JSON.parse(await fs.readFile(board, 'utf8')), id)?.notes ?? []
  return notes.some((n) => n.by !== 'human' && Date.parse(n.at) > Date.parse(taken.at)) ? null : { at: taken.at }
}

/** The approvals of one worker. Every call reads the config again, so turning approvals on, off or pausing them
 *  takes effect at once; boards that are not in it, nor have `auto` on, are never recorded and never start anything.
 *  @param {any} orca @param {(item: any) => void} show @param {{
 *    settings: (board: string) => Promise<any>, boards: () => Promise<string[]>, yield: (board: string) => Promise<void>,
 *    state: (board: string) => Promise<Record<string, any>>, launchedAt: (board: string, id: string) => Promise<number>,
 *    start: (board: string, id: string, settings: any) => Promise<{ error: string | null }>, changed: () => void }} auto the agents that
 *  start by themselves (worker.mjs) */
export function approvals(orca, show, auto) {
  const engines = new Map()
  let configWarning = null
  const warn = () => show(configWarning ?? [...engines.values()].map((e) => e.warning).find(Boolean) ?? null)
  const config = async () => {
    const cfg = await readConfig()
    keepReceiver().catch((e) => orca.log(`could not keep the agent approvals receiver up to date: ${e.message}`))
    configWarning = cfg?.error ? { id: 'open', tone: 'warning', tooltip: `Kanvas: agent approvals are off because the config is not valid (${cfg.error.slice(0, 200)})` } : null
    if (cfg?.error) orca.log(`agent approvals off: ${cfg.error}`)
    warn()
    // A board uses one way or the other: its automation goes first.
    for (const b of cfg?.boards ?? []) await auto.yield(b.board).catch((e) => orca.log(`${b.board}: ${e.message}`))
    return cfg
  }
  /** How an approval of this board (its real path) starts an agent now: its automation, by itself, or null. */
  const entryOf = async (board, given) => {
    const cfg = given === undefined ? await readConfig() : given
    if (cfg?.boards?.some((b) => b.board === board)) return entryFor(board, cfg)
    const s = await auto.settings(board)
    return s.who === 'agent' ? { ...s, board, auto: true, hold: s.paused ? PAUSED : cfg?.error ? BROKEN : null, delayMs: io.delayMs } : null
  }
  const engineFor = (entry) => {
    let e = engines.get(entry.board)
    if (!e) { e = engine(orca, entry.board, warn, entryOf, auto); engines.set(entry.board, e) }
    return e
  }
  // At start (Orca opened again, the worker restarted): pick up what was waiting or not delivered.
  config().then((cfg) => { for (const b of cfg?.error || cfg?.paused ? [] : cfg?.boards ?? []) engineFor(b).wake() }).catch(() => {})
  auto.boards().then((list) => { for (const board of list) engineFor({ board }).wake() }).catch((e) => orca.log(`agents that start by themselves: ${e.message}`))
  return {
    /** Every successful save of the editor, approval or not. */
    async saved(board, text, ids, editor) {
      const real = await fs.realpath(board).catch(() => board)
      const known = engines.get(real)
      if (!ids?.length) return known?.saved(text)
      const entry = await entryOf(real, await config())
      if (!entry) return orca.log(`approved ${ids.join(', ')}: agent approvals are off for this board, nothing is recorded or started`)
      await engineFor(entry).saved(text)
      await engineFor(entry).record(ids, text, editor, entry)
    },
    /** withdraw(), in turn with everything else that writes this board's registry. */
    async withdraw(board, id) {
      const real = await fs.realpath(board)
      return engines.has(real) ? engines.get(real).withdraw(id) : withdraw(real, id)
    },
    /** What the approvals of this board do now, for the panel and the page: `automation`, or the settings of the agents
     *  that start by themselves, why they all wait (`hold`), and in order the cards approved and not started:
     *  { id, unmet } or { id, error }. */
    async now(board) {
      const cfg = await readConfig(), automation = !!cfg?.boards?.some((b) => b.board === board)
      const settings = await auto.settings(board), entry = automation ? null : await entryOf(board, cfg)
      return { automation, settings, hold: entry?.hold ?? null, queue: entry ? await waiting(board) : [] }
    },
    /** Looks at the board soon: its settings changed. */
    wake: (board) => engineFor({ board }).wake(),
    /** Ends the approvals that wait for an agent to start by itself. */
    drop: (board) => engineFor({ board }).drop(),
    retry: () => { for (const e of engines.values()) e.retry() },
    item: () => configWarning ?? [...engines.values()].map((e) => e.warning).find(Boolean) ?? null,
    stop: () => { for (const e of engines.values()) e.stop() },
    async status() {
      const cfg = await readConfig()
      await keepReceiver().catch((e) => orca.log(`could not keep the agent approvals receiver up to date: ${e.message}`))
      const state = !cfg ? 'off' : cfg.error ? 'invalid' : cfg.paused ? 'paused' : cfg.boards.length ? 'on' : 'off'
      return { state, config: configFile(), error: cfg?.error ?? null, boards: cfg?.boards?.map((b) => b.board) ?? [], receiver: receiverFile() }
    },
  }
}

/** Approvals that wait for an agent to start by itself, or could not get one: the last one of each card, while it is To do. */
async function waiting(board) {
  const reg = await loadRegistry(board)
  if (!reg) return []
  const now = JSON.parse(await fs.readFile(board, 'utf8')), out = new Map()
  for (const a of reg.approvals) {
    const id = String(a.task).toUpperCase(), r = readiness(now, id)
    out.delete(id)
    if (!a.auto || !['ready', 'blocked'].includes(r.state)) continue
    if (a.status === 'pending' || a.status === 'waiting') out.set(id, { id, unmet: r.unmet ?? null })
    if (a.status === 'failed') out.set(id, { id, error: a.error })
  }
  return [...out.values()]
}

/** One configured board: record, wait, check again, start its automation; a failed start is retried. Or, with `auto`, start
 *  an agent on each card; there a failed start is not retried. */
function engine(orca, board, changed, entryOf, auto) {
  /** @type {Promise<unknown>} */
  let chain = Promise.resolve()
  let timer = null
  const self = { warning: null }
  const inFlight = new Set()
  const warn = (text) => {
    if ((self.warning?.tooltip ?? null) === (text ?? null)) return
    self.warning = text ? { id: 'open', tone: 'warning', tooltip: text } : null
    changed()
  }
  /** Runs `fn` after every earlier turn and resolves with its result; a failure still lets the next turn run.
   *  @template T @param {() => T | Promise<T>} fn @returns {Promise<T>} */
  const serial = (fn) => {
    const run = chain.then(fn)
    chain = run.catch((e) => { orca.log(`approvals failed: ${e.message}`); warn(`Kanvas: agent approvals could not be processed (${e.message}). Details in the plugin logs; click to retry`) })
    return run
  }
  // An approval sets the time; a board change or a start only asks for a look if none is due.
  let delayMs = io.delayMs
  const at = (ms, reset) => {
    if (stopped || (timer && !reset)) return
    clearTimeout(timer)
    timer = setTimeout(() => { timer = null; flush(false).catch(() => {}) }, ms)
    timer.unref?.()
  }

  async function record(ids, text, editor, entry) {
    const written = JSON.parse(text), now = new Date().toISOString()
    await serial(async () => {
      const reg = (await loadRegistry(board)) ?? { version: 1, board, approvals: [], notices: [] }
      // Approved again: that one counts, in its new turn.
      if (entry.auto) for (const a of reg.approvals) if (a.auto && ids.includes(a.task) && open(a)) Object.assign(a, { status: 'dropped', reason: 'approved again' })
      for (const id of ids) reg.approvals.push({ task: id, at: now, editor, scope: scopeOf(findTask(written, id)), status: 'pending', ...(entry.auto ? { auto: true } : {}) })
      await saveRegistry(board, reg)
    })
    delayMs = entry.delayMs
    orca.log(`approved ${ids.join(', ')}; ${entry.auto ? 'agents start' : 'the configured automation starts'} in ${Math.round(delayMs / 1000)} s if they are still ready`)
    if (entry.auto) auto.changed()
    at(delayMs, true)
  }

  // Every save: an approval whose card is back in Proposed (its Undo) or gone ends there, so a later move to To do
  // that is no Approve (a drag, a redo) never revives it.
  async function saved(text) {
    if (!(await exists(registryOf(board)))) return
    const written = JSON.parse(text)
    await serial(async () => {
      const reg = await loadRegistry(board)
      const undone = (reg?.approvals ?? []).filter((a) => open(a) && (findTask(written, a.task)?.state ?? 'proposed') === 'proposed')
      for (const a of undone) {
        Object.assign(a, { status: 'dropped', reason: findTask(written, a.task) ? 'undone: back in Proposed' : 'deleted' })
        delete a.waitingOn
        orca.log(`approval of ${a.task} dropped: ${a.reason}`)
      }
      if (undone.length) await saveRegistry(board, reg)
      if (undone.some((a) => a.auto)) auto.changed()
    })
  }

  // Looks at the registry and the board in one turn, then starts the automation outside it, so a save never waits
  // for Orca. The notices are on disk before the run starts, so the run always finds them; one run serves every
  // notice due; a run more (a retry whose first try did start) finds them claimed, since each is claimed once.
  async function flush(force) {
    const entry = await entryOf(board)
    if (!entry) return
    if (entry.auto) return launch(entry)
    const sends = await serial(() => review(force, entry))
    if (!sends.length) return
    const ids = sends.map((n) => n.id), cards = sends.flatMap((n) => n.tasks).join(', ')
    let outcome
    try {
      const out = await runAutomation(entry)
      outcome = { status: 'sent', run: out.run, error: undefined }
      orca.log(`notice ${ids.join(', ')} for ${cards}: started automation ${entry.automation} (run ${out.run}, ${out.status})`)
    } catch (e) {
      outcome = { status: 'failed', error: e.message }
      orca.log(`notice ${ids.join(', ')} for ${cards}: automation ${entry.automation} NOT started: ${e.message}`)
    }
    await serial(async () => {
      for (const id of ids) inFlight.delete(id) // before the outcome is on disk, so a retry that reads it may start at once
      const reg = await loadRegistry(board), now = new Date().toISOString()
      for (const n of reg.notices) {
        if (!ids.includes(n.id) || (n.status !== 'sending' && n.status !== 'failed')) continue
        Object.assign(n, outcome, outcome.status === 'sent' ? { sentAt: now } : {})
        if (!n.error) delete n.error
      }
      await saveRegistry(board, reg)
      warnFor(reg)
    }).finally(() => { for (const id of ids) inFlight.delete(id) })
  }
  const warnFor = (reg) => {
    const failed = reg.notices.filter((n) => n.status === 'failed')
    warn(failed.length ? `Kanvas: the automation for ${failed.flatMap((n) => n.tasks).join(', ')} did not start (${failed[0].error}). Click to retry; it is also retried with the next change of the board` : null)
  }

  /** The approvals whose card is ready, in order; the others wait for their dependencies or end there, with the reason. */
  function sift(reg, now, own) {
    const ready = []
    for (const a of reg.approvals.filter((x) => open(x) && !!x.auto === own)) {
      const t = findTask(now, a.task), r = readiness(now, a.task)
      const drop = !t ? 'deleted'
        : scopeOf(t) !== a.scope ? CHANGED
        : r.state === 'proposed' ? 'undone: back in Proposed'
        : r.state !== 'ready' && r.state !== 'blocked' ? `taken or finished meanwhile (${r.state})` : null
      // A person who left an agent to start by itself is told why it did not.
      if (drop) { Object.assign(a, own && drop === CHANGED ? { status: 'failed', error: `${CHANGED}: approve it again, or start the agent yourself` } : { status: 'dropped', reason: drop }); delete a.waitingOn; orca.log(`approval of ${a.task} dropped: ${drop}`); continue }
      if (r.state === 'blocked') {
        if (a.status !== 'waiting') orca.log(`approval of ${a.task} waits for ${r.unmet.join(', ')}`)
        Object.assign(a, { status: 'waiting', waitingOn: r.unmet })
        continue
      }
      delete a.waitingOn
      ready.push(a)
    }
    return ready
  }

  async function review(force, entry) {
    const reg = await loadRegistry(board)
    if (!reg) return []
    const before = JSON.stringify(reg)
    const now = JSON.parse(await fs.readFile(board, 'utf8'))
    const ready = sift(reg, now, false)
    if (ready.length) {
      const notice = { id: randomUUID(), tasks: [...new Set(ready.map((a) => findTask(now, a.task).id))], at: new Date().toISOString(), automation: entry.automation, status: 'sending', attempts: 0 }
      for (const a of ready) Object.assign(a, { status: 'noticed', notice: notice.id })
      reg.notices.push(notice)
    }
    const sends = []
    for (const n of reg.notices) {
      if (inFlight.has(n.id) || (n.status !== 'sending' && n.status !== 'failed' && n.status !== 'sent')) continue
      if (await exists(claimOf(board, n.id))) { n.status = 'consumed'; delete n.error; continue } // the agent has it
      if (n.status === 'sent' || (n.status === 'failed' && !force && Date.now() - Date.parse(n.lastAttemptAt) < entry.retryMs)) continue
      Object.assign(n, { status: 'sending', attempts: n.attempts + 1, lastAttemptAt: new Date().toISOString() })
      inFlight.add(n.id)
      sends.push({ ...n })
    }
    // Saved before sending: if Orca or this worker stops halfway, the notice is retried with its same id.
    if (JSON.stringify(reg) !== before) await saveRegistry(board, reg)
    warnFor(reg)
    return sends
  }

  // Agents that start by themselves. A card is marked `starting` on disk before Orca is asked, and start() saves the
  // launch itself just before it asks: after a restart halfway, a card with that launch had its start, and one without it
  // never reached Orca and goes on waiting. So nothing starts twice and nothing is lost.
  let picking = false
  async function launch({ hold }) {
    if (hold === PAUSED) return // wake() comes with the change
    if (hold || picking) return at(io.delayMs, false)
    picking = true
    let due = []
    try {
      const flying = [...inFlight] // before the agents are asked for: one of these is in this list or already in that one
      const agents = await auto.state(board)
      due = await serial(() => pick(new Set([...flying, ...Object.keys(agents).filter((id) => holdsPlace(agents[id].state))])))
    } catch (e) {
      orca.log(`no agent started by itself: ${e.message}`)
      at(io.delayMs, false)
    } finally { picking = false }
    await Promise.all(due.map(async ({ task, settings }) => {
      let error
      try { ({ error } = await auto.start(board, task, settings)) } catch (e) { error = e.message }
      await serial(async () => {
        inFlight.delete(task.toUpperCase())
        const reg = await loadRegistry(board)
        for (const a of reg?.approvals ?? []) if (a.auto && a.task === task && a.status === 'starting') await settle(a, { status: 'failed', error: String(error).slice(0, 500) })
        if (reg) await saveRegistry(board, reg)
      }).finally(() => inFlight.delete(task.toUpperCase()))
      auto.changed()
      at(io.delayMs, false)
    }))
  }
  /** Ends a start: the card has that launch, and shows how it goes; or it does not, and then `other`. */
  const settle = async (a, other) => { Object.assign(a, (await auto.launchedAt(board, a.task)) >= Date.parse(a.tried) ? { status: 'started' } : other) }

  /** Takes the next approvals, no more than the places left: `busy` are the cards whose agent holds one. */
  async function pick(busy) {
    const reg = await loadRegistry(board), entry = await entryOf(board) // again: it may have been turned off or paused meanwhile
    if (!reg || !entry?.auto || entry.hold) return []
    const before = JSON.stringify(reg)
    for (const a of reg.approvals) if (a.auto && a.status === 'starting' && !inFlight.has(a.task.toUpperCase())) await settle(a, { status: 'pending' })
    const now = JSON.parse(await fs.readFile(board, 'utf8')), ready = sift(reg, now, true)
    for (const id of inFlight) busy.add(id)
    const old = ready.filter((a) => Date.now() - Date.parse(a.at) >= entry.delayMs) // Undo is over
    const due = old.slice(0, Math.max(0, entry.limit - busy.size))
    for (const a of due) { Object.assign(a, { status: 'starting', tried: new Date().toISOString() }); inFlight.add(a.task.toUpperCase()) }
    if (JSON.stringify(reg) !== before) {
      try { await saveRegistry(board, reg) } catch (e) { for (const a of due) inFlight.delete(a.task.toUpperCase()); throw e }
      auto.changed()
    }
    if (ready.length > due.length) at(io.delayMs, false) // a terminal that is closed sends no event: look again
    return due.map((a) => ({ task: a.task, settings: entry }))
  }

  // The board changes by any hand (CLI, agents, this editor): approvals waiting on dependencies are looked at again.
  // Normally a watch on its folder; if that cannot start or fails later, a stat poll of this board only. Either one
  // only asks for a look (coalesced by `at`), so the delay, Undo and every check of `review` still apply.
  let watcher = null, polling = null, stopped = false
  const poll = (e) => {
    if (stopped || polling) return
    watcher?.close()
    watcher = null
    orca.log(`agent approvals: the board's folder cannot be watched (${e?.code || e?.message || e}); checking the board every ${POLL_MS / 1000} s instead`)
    polling = (now, before) => { if (now.mtimeMs !== before.mtimeMs || now.size !== before.size || now.ino !== before.ino) at(delayMs, false) }
    io.watchFile(board, { persistent: false, interval: POLL_MS }, polling)
  }
  try {
    watcher = io.watch(path.dirname(board), { persistent: false }, (_, name) => { if (!name || name === BOARD) at(delayMs, false) })
    watcher.on('error', poll)
  } catch (e) { poll(e) }
  return Object.assign(self, {
    saved: (text) => saved(text).catch(() => {}),
    record: (ids, text, editor, entry) => record(ids, text, editor, entry).catch((e) => { orca.log(`approval not recorded: ${e.message}`); warn(`Kanvas: an approval could not be recorded (${e.message}); tell your agent by hand`) }),
    withdraw: (id) => serial(async () => {
      const claimed = await withdraw(board, id), reg = await loadRegistry(board)
      if (reg) warnFor(reg)
      return claimed
    }),
    drop: () => serial(async () => {
      const reg = await loadRegistry(board), mine = reg?.approvals.filter((a) => a.auto && (open(a) || a.status === 'failed')) ?? []
      for (const a of mine) { Object.assign(a, { status: 'dropped', reason: 'who works on the board changed' }); delete a.waitingOn; delete a.error }
      if (mine.length) await saveRegistry(board, reg)
    }),
    retry: () => flush(true).catch(() => {}),
    wake: () => at(delayMs, false),
    stop: () => {
      stopped = true
      clearTimeout(timer)
      watcher?.close()
      if (polling) io.unwatchFile(board, polling)
    },
  })
}

// The agent's commands. Always a board the local config lists: never one named by the folder the agent runs in,
// by a card or by the message that woke it.
//   node approvals.mjs status
//   node approvals.mjs pending --board <path/to/kanvas.json>
//   node approvals.mjs claim <notice-id> --board <path/to/kanvas.json>
// Exit codes: 0 ok; 1 error; 2 nothing to do (unknown or invalid notice, board not configured, approvals off);
// 3 the notice was already claimed (a duplicate or a retry: do nothing).
export async function cli(argv) {
  const at = argv.indexOf('--board'), board = at >= 0 ? argv[at + 1] : null
  const [cmd, id] = at < 0 ? argv : argv.filter((_, i) => i !== at && i !== at + 1)
  const cfg = await readConfig()
  if (cmd === 'status') {
    const boards = cfg && !cfg.error ? cfg.boards : []
    const rows = []
    for (const b of boards) rows.push({ board: b.board, automation: b.automation, pending: await pending(b).catch((e) => ({ error: e.message })) })
    return { code: cfg?.error ? 1 : 0, out: { ok: !cfg?.error, config: configFile(), state: !cfg ? 'off (no config)' : cfg.error ? `off (invalid: ${cfg.error})` : cfg.paused ? 'paused' : boards.length ? 'on' : 'off (no boards)', boards: rows } }
  }
  if (cmd !== 'pending' && cmd !== 'claim') return { code: 1, out: { ok: false, error: 'usage: node approvals.mjs status | pending --board <kanvas.json> | claim <notice-id> --board <kanvas.json>' } }
  if (cfg?.error) return { code: 1, out: { ok: false, error: cfg.error } }
  if (!board) return { code: 1, out: { ok: false, error: 'expected --board <path/to/kanvas.json>' } }
  const entry = await entryFor(path.resolve(board), cfg)
  if (!entry) return cmd === 'pending' ? { code: 0, out: [] } : { code: 2, out: { ok: false, error: `agent approvals are off for ${board} (it is not in ${configFile()}, or they are paused): do nothing` } }
  if (cmd === 'pending') return { code: 0, out: await pending(entry) }
  const { code, ...out } = await claim(entry, id)
  return { code, out }
}

// Run as a command, by whichever path (the copy in the config folder, the plugin's folder, a home folder behind a
// link): compared by real path, as Node resolved this module.
const isMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(RECEIVER) } catch { return false } }
if (process.argv[1] && isMain()) {
  const { code, out } = await cli(process.argv.slice(2)).catch((e) => ({ code: 1, out: { ok: false, error: e.message } }))
  console.log(JSON.stringify(out, null, 2))
  process.exitCode = code
}
