// A stand-in Orca for the tests of agents that start on cards: as the real one, it names the same worktree differently in
// each place (its lists and workspace.create, its hooks, and its terminals before and after a restart), masks most errors,
// and has a CLI on PATH. Nothing reaches the real Orca.
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as main from '../worker.mjs'
import { io, registryOf } from '../approvals.mjs'
import { limited } from './limits.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const SAMPLE = path.join(here, 'fixtures', 'trailhead.json')
export const L = 'fixture launcher', AUTOMATION = '11111111-2222-4333-8444-555555555555'
export const tmp = (name) => mkdtempSync(path.join(tmpdir(), `kanvas-agents-${name}-`))
// What a plugin gets for most of Orca's errors: the reason goes only to the plugin's log.
export const masked = (made) => hostError('action_failed', `Orca could not complete this action${made ? `; the workspace was created: ${made}` : ''}`)
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const until = async (fn) => { for (let i = 0; i < 500 && !fn(); i++) await sleep(10); assert.ok(fn()) }

/** A board in a folder without code (AP-04 ready, BT-02 blocked), two Git projects, and an Orca that has them. */
export function setup() {
  const home = tmp('home'), dir = tmp('board'), app = tmp('app'), site = tmp('site')
  process.env.KANVAS_FOR_ORCA_HOME = home
  // The CLI's answer to `agent installed`; on PATH only here, so no test asks the real one.
  const bin = tmp('bin'), cli = path.join(bin, 'orca-ide'), oldPath = process.env.PATH
  // `worktree create` asks this process, as the real one asks Orca.
  const sock = path.join(bin, 'sock')
  writeFileSync(path.join(bin, 'ask.cjs'), `let said = ''; const s = require('node:net').connect(${JSON.stringify(sock)}); s.end(JSON.stringify(process.argv.slice(2)))
s.on('data', (d) => { said += d }).on('close', () => { process.stdout.write(said); process.exitCode = said.includes('"ok":true') ? 0 : 1 })`)
  writeFileSync(cli, `#!/bin/sh\n[ "$1" = repo ] && exec cat "${bin}/repo"\ncase "$1" in worktree|orchestration|bot|automations) exec "${process.execPath}" "${bin}/ask.cjs" "$@";; esac\n[ "$1 $2" = "agent launch" ] && exec "${process.execPath}" "${bin}/ask.cjs" "$@"\necho "$@" >> "${bin}/calls"\necho '{"ok":true,"result":{"agents":[{"id":"claude","name":"Claude","default":false},{"id":"codex","name":"Codex","default":true}]}}'\n`)
  chmodSync(cli, 0o755)
  writeFileSync(path.join(bin, 'repo'), '{"ok":true,"result":{"repo":{"id":"p-app"}}}')
  process.env.PATH = `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`
  const file = path.join(dir, 'kanvas.json')
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  const edit = (fn) => { const b = read(); fn(b, (id) => b.tasks.find((t) => t.id === id)); writeFileSync(file, JSON.stringify(b, null, 2) + '\n') }
  writeFileSync(file, readFileSync(SAMPLE))
  writeFileSync(path.join(dir, 'kanvas.kanvas'), L)
  edit((b, t) => { t('AP-02').state = 'done' })
  const orca = {
    projects: [
      { id: 'p-app', name: 'app', kind: 'git', path: app, hostId: 'local', hidden: false },
      { id: 'p-site', name: 'site', kind: 'git', path: site, hostId: 'local', hidden: false },
      { id: 'p-notes', name: 'notes', kind: 'folder', path: dir, hostId: 'local', hidden: false },
      { id: 'p-far', name: 'far', kind: 'git', path: '/srv/far', hostId: 'ssh:box', hidden: false },
      { id: 'p-old', name: 'old', kind: 'git', path: '/srv/old', hostId: 'local', hidden: true },
    ],
    workspaces: [{ id: 'folder:board', kind: 'folder', name: 'notes', path: dir, projectId: 'p-notes', branch: null, hostId: 'local' }],
    terminals: {}, agents: {}, n: 0, launched: [], storage: {}, cliCalls: [],
    /** What `worktree create` of the CLI does with its arguments; null is no answer. */
    async cli(p) {
      const { terminalId } = await orca.made(p, true)
      return { ok: true, result: { launch: { worktreeId: `${p.projectId}::${orca.workspaces.at(-1).path}`, outcome: { kind: 'terminal', handle: terminalId }, receipt: { detail: 'requested' } } } }
    },
    /** The person's bots, and Orca's mail for them: as the real one, it keeps what it takes and gives one request its same
     *  answer again. `lose` is how many answers never arrive, `down` an error of Orca. */
    bots: [{ id: 'b-1', name: 'Marta', paused: false }, { id: 'b-2', name: 'Otis', paused: false }], chats: [{ id: 'c-old', title: 'Garden', bot: 'b-1' }],
    mail: [], receipts: {}, sends: 0, lose: 0, down: null,
    bot(args, of) {
      const ok = (result) => ({ ok: true, result }), no = (code, message) => ({ ok: false, error: { code, message } })
      if (args[0] === 'worktree') { // show
        const w = orca.workspaces.find((x) => [`name:${x.name}`, `path:${x.path}`, `id:${x.projectId}::${x.path}`].includes(of('worktree')))
        return w ? ok({ worktree: { id: `${w.projectId}::${w.path}`, path: w.path } }) : no('selector_not_found', 'No worktree matches')
      }
      if (args[0] === 'automations') return ok({ automation: { id: of('id'), ...(orca.botOfAutomation ? { bot: { botId: orca.botOfAutomation } } : {}) } })
      if (args[0] === 'orchestration' && !of('to').startsWith('bot:')) return orca.tell(args, of, ok, no)
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: orca.bots, unreachable: [] })
      const bot = orca.bots.find((b) => b.id === (of('bot') ?? of('to').slice(4)))
      if (!bot) return no('bot_not_found', 'No bot')
      if (args[0] === 'bot') return ok({ bot: bot.name, chats: orca.chats.filter((c) => c.bot === bot.id) })
      orca.sends++
      if (orca.down) return no(orca.down, 'Orca says no')
      const request = of('retry-request'), said = JSON.stringify(args)
      if (orca.receipts[request]) return orca.receipts[request].said === said ? orca.receipts[request].answer : no('request_mismatch', 'Another message')
      if (bot.paused) return no('bot_paused', `${bot.name} is paused`)
      let chat = of('chat')
      if (chat === 'new') orca.chats.push({ id: chat = `c-${++orca.n}`, title: of('subject'), bot: bot.id })
      else if (!orca.chats.some((c) => c.id === chat && c.bot === bot.id && !c.closed)) return no('bot_chat_not_found', `${bot.name} has no chat ${chat}`)
      orca.mail.push({ bot: bot.id, chat, type: of('type'), from: of('from'), subject: of('subject'), body: of('body'), claim: / claim (\S+) /.exec(of('body'))?.[1] })
      return (orca.receipts[request] = { said, answer: ok({ message: { id: `msg_${orca.mail.length}`, to_handle: `orca_session_id:${chat}` } }) }).answer
    },
    /** Mail for an agent in a terminal, as Orca was seen to do it: one that ended its turn reads it by itself, one at work
     *  when that turn ends, and with no agent there Orca writes nothing in the shell, keeps it and warns. */
    told: [], deaf: false,
    tell(args, of, ok, no) {
      orca.sends++
      const request = of('retry-request'), said = JSON.stringify(args), to = of('to')
      if (orca.receipts[request]) return orca.receipts[request].said === said ? orca.receipts[request].answer : no('request_mismatch', 'Another message')
      const w = Object.keys(orca.terminals).find((id) => orca.terminals[id].some((x) => x.id === to))
      if (!w) return no('terminal_not_found', `No terminal ${to}`)
      const a = orca.agents[w].find((x) => x.terminalId === to)
      orca.told.push({ to, subject: of('subject'), body: of('body'), state: a?.state ?? 'shell' })
      if (a?.state === 'done' && !orca.deaf) Object.assign(a, { state: 'working', stateStartedAt: Date.now() + 1 })
      return (orca.receipts[request] = { said, answer: ok({ message: { id: `msg_t${orca.told.length}` }, warnings: a ? [] : [`Queued. Orca can't notify the agent in ${to} right now with the evidence it has`] }) }).answer
    },
    /** A new agent in a workspace that is there. */
    async launch({ workspaceId, agent, prompt }) {
      const n = ++orca.n, w = orca.workspaces.find((x) => x.id === workspaceId)
      orca.again.push({ workspaceId, agent, prompt })
      orca.terminals[w.id].push({ id: `term_${n}` })
      orca.agents[w.id].push({ terminalId: `term_${n}`, title: null, agent, state: 'working', stateStartedAt: Date.now() })
      return { terminalId: `term_${n}` }
    },
    again: [],
    /** What workspace.create does, up to starting the agent; tests put another one in its place. */
    async create(p) { return orca.made(p, true) },
    async made(p, withAgent) {
      const n = ++orca.n, project = orca.projects.find((x) => x.id === p.projectId)
      const wt = path.join(project.path, '..', `${path.basename(project.path)}-${p.name}`)
      mkdirSync(wt)
      dirs.push(wt)
      const w = { id: `identity:wt2:local:${n}`, kind: 'worktree', name: p.name, path: wt, projectId: p.projectId, branch: p.name, hostId: 'local' }
      orca.workspaces.push(w)
      orca.terminals[w.id] = []
      orca.agents[w.id] = []
      if (!withAgent) return { workspaceId: w.id }
      const event = { source: 'renderer', agent: p.agent, command: p.agent, env: {}, workspaceId: `${p.projectId}::${wt}`, workspaceKind: 'worktree', cwd: wt }
      // The hook is over before the agent starts. orca/testing settles it only once workspace.create has too, so its
      // log says when.
      const { worker } = orca, before = worker.logs.length
      const env = worker.hooks.fire('agent.launch.before', event).then((out) => out.event.env)
      for (let i = 0; i < 100 && worker.logs.length === before; i++) await sleep(5)
      orca.launched.push({ ...p, cwd: wt, env, workspace: w })
      orca.terminals[w.id].push({ id: `term_${n}` })
      orca.agents[w.id].push({ terminalId: `term_${n}`, title: null, agent: p.agent, state: 'working', stateStartedAt: 1 })
      return { workspaceId: w.id, terminalId: `term_${n}` }
    },
    /** An Orca restart: every terminal has a new id. */
    restart() {
      for (const [id, list] of Object.entries(orca.terminals)) {
        for (const x of list) { const was = x.id; x.id = `${was}_again`; for (const a of orca.agents[id]) if (a.terminalId === was) a.terminalId = x.id }
      }
    },
  }
  const dirs = [home, dir, app, site, bin], live = []
  const server = createServer({ allowHalfOpen: true }, async (s) => {
    let said = ''
    for await (const d of s) said += d
    const args = JSON.parse(said), of = (flag) => args.find((a) => a.startsWith(`--${flag}=`))?.slice(flag.length + 3)
    if (args[0] === 'agent') {
      orca.cliCalls.push(args)
      const { terminalId } = await orca.launch({ workspaceId: orca.workspaces.find((w) => `path:${w.path}` === of('worktree')).id, agent: of('agent'), prompt: of('prompt') })
      return s.end(JSON.stringify({ ok: true, result: { outcome: { kind: 'terminal', handle: terminalId } } }))
    }
    if (args[0] !== 'worktree' || args[1] === 'show') {
      const out = orca.bot(args, of)
      if (args[0] === 'orchestration' && out.ok && orca.lose && orca.lose--) return s.end('')
      return s.end(JSON.stringify(out))
    }
    orca.cliCalls.push(args)
    const out = await orca.cli({ projectId: of('repo').replace(/^id:/, ''), name: of('name'), agent: of('agent'), prompt: of('prompt') })
    s.end(out ? JSON.stringify(out) : '')
  }).listen(sock)
  /** A worker, new or after a restart: the plugin's storage stays. */
  const mount = async () => {
    const known = (list, id) => { if (!orca.workspaces.some((w) => w.id === id)) throw hostError('action_failed', `No workspace ${id}`); return list[id] ?? [] }
    const host = mockHost({ results: {
      'workspace.list': () => ({ workspaces: structuredClone(orca.workspaces), truncated: false }),
      'project.list': () => ({ projects: structuredClone(orca.projects), truncated: false }),
      'workspace.readContext': null, 'workspace.open': { opened: true }, 'editor.open': { opened: true }, 'statusBar.update': { ok: true }, 'terminal.focus': { focused: true },
      'agents.list': ({ workspaceId }) => ({ agents: structuredClone(known(orca.agents, workspaceId)) }),
      'terminal.list': ({ workspaceId }) => ({ terminals: structuredClone(known(orca.terminals, workspaceId)), truncated: false }),
      'workspace.create': (p) => orca.create(p), 'agent.launch': (p) => orca.launch(p),
      'storage.get': ({ key }) => ({ value: structuredClone(orca.storage[key] ?? null) }),
      'storage.set': ({ key, value }) => { orca.storage[key] = structuredClone(value); return { ok: true } },
      'storage.keys': () => ({ keys: Object.keys(orca.storage) }),
    } })
    orca.worker = limited(await mountWorker(main, { host, hooks: ['agent.launch.before'] }))
    live.push(orca.worker)
    return orca.worker
  }
  const ask = (name, input = {}) => orca.worker.request(name, { workspace: 'folder:board', launcher: L, ...input })
  /** What the page knows of each card, without who works on the board. */
  const cards = async (input) => { const { auto, ...rest } = await ask('agent.state', input); return rest }
  const start = (input = {}) => ask('agent.start', { task: 'AP-04', project: 'p-app', agent: 'claude', prompt: 'Do it', ...input })
  /** What the editor saves: a change of the board, and in `more` what the person did in it. */
  const save = async (change, more = {}) => {
    const { etag, text } = await ask('board.read'), b = JSON.parse(text)
    change((id) => b.tasks.find((x) => x.id === id), b)
    const { status } = await ask('board.write', { ifMatch: etag, text: JSON.stringify(b, null, 2) + '\n', ...more })
    assert.equal(status, 200)
  }
  const approve = (...ids) => save((task) => { for (const id of ids) task(id).state = 'todo' }, { approve: ids })
  /** What a person writes on a card in the page: a note (a reply, if it was asking), or a card sent back from Review. */
  const note = (id, text = 'Yes') => save((task) => { task(id).notes.push({ at: new Date().toISOString(), by: 'human', text }) }, { wrote: [id] })
  const sendBack = (id) => save((task) => { Object.assign(task(id), { state: 'todo' }); task(id).notes.push({ at: new Date().toISOString(), by: 'human', text: 'Sent back: no' }) }, { wrote: [id] })
  /** An agent, with the CLI. */
  const asks = (id) => edit((b, task) => { Object.assign(task(id), { state: 'doing' }); task(id).notes.push({ at: new Date().toISOString(), by: 'claude', text: 'Question: which one?' }) })
  /** Who works on the board, as the Kanvas panel says it. */
  const who = (settings) => orca.worker.request('auto.set', { board: 'folder:board', ...settings }, { panel: 'boards' })
  const creates = () => live.flatMap((w) => w.host.callsOf('workspace.create'))
  const cleanup = async () => {
    for (const w of live) await w.deactivate()
    server.close()
    process.env.PATH = oldPath
    delete process.env.KANVAS_FOR_ORCA_HOME
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  }
  return { home, dir, app, bin, file, read, edit, orca, mount, ask, cards, start, save, approve, note, sendBack, asks, who, creates, cleanup }
}
/** A test on its own setup, with a worker running. */
export const on = (name, fn, options = {}) => test(name, { timeout: 60000, ...options }, async () => {
  const t = setup()
  try { await t.mount(); await fn(t); assert.deepEqual(t.orca.worker.refusals, []) } finally { await t.cleanup() }
})
/** The same where an approval waits `delay` ms and a refused message `retry` ms, with `cards` proposed MP-11, MP-12… that wait
 *  for nothing. */
export const cardsOn = (name, fn, { delay = 150, cards = 0, retry = 60000, back = 0 } = {}) => on(name, async (t) => {
  const was = { ...io }
  Object.assign(io, { delayMs: delay, retryMs: retry, backMs: back })
  t.ids = Array.from({ length: cards }, (_, i) => `MP-${11 + i}`)
  t.registry = registryOf(t.file)
  if (cards) t.edit((b) => b.tasks.push(...t.ids.map((id) => ({ id, title: id, state: 'proposed', group: 'MP', deps: [], at: '2026-01-01T00:00:00Z', by: 'agent', desc: '', notes: [] }))))
  t.edit((b, task) => { task('MP-04').state = 'done' }) // AP-03 waits for nothing
  try { await fn(t) } finally { Object.assign(io, was) }
})
export const registry = (t) => JSON.parse(readFileSync(registryOf(t.file), 'utf8'))
