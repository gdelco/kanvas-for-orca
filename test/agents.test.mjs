// `orca plugin test .`: agents started from a card (agents.mjs) through the real worker, on copies of the sample
// board and a stand-in Orca that, as the real one, names the same worktree differently in each place: its lists and
// workspace.create, its hooks, and its terminals before and after a restart. Nothing reaches the real Orca.
// With KANVAS_PY=<kanvas.py> an agent's commands also run for real, from a board in another project.
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, promises as fs, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as main from '../worker.mjs'
import { limited } from './limits.mjs'
import { fakeTool } from './tools.mjs'
import { defaultPrompt, installedAgents, MAX_PROMPT, preselect } from '../agents.mjs'
import { claim, claimOf, entryFor, registryOf } from '../approvals.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const SAMPLE = path.join(here, 'fixtures', 'trailhead.json')
const KANVAS_PY = process.env.KANVAS_PY && existsSync(process.env.KANVAS_PY) ? process.env.KANVAS_PY : null
const L = 'fixture launcher', AUTOMATION = '11111111-2222-4333-8444-555555555555'
const tmp = (name) => mkdtempSync(path.join(tmpdir(), `kanvas-agents-${name}-`))
// What a plugin gets for most of Orca's errors: the reason goes only to the plugin's log.
const masked = (made) => hostError('action_failed', `Orca could not complete this action${made ? `; the workspace was created: ${made}` : ''}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn) => { for (let i = 0; i < 500 && !fn(); i++) await sleep(10); assert.ok(fn()) }

/** A board in a folder without code (AP-04 ready, BT-02 blocked), two Git projects, and an Orca that has them. */
function setup() {
  const home = tmp('home'), dir = tmp('board'), app = tmp('app'), site = tmp('site')
  process.env.KANVAS_FOR_ORCA_HOME = home
  // The CLI's answer to `agent installed`; on PATH only here, so no test asks the real one.
  const bin = tmp('bin'), cli = path.join(bin, 'orca-ide'), oldPath = process.env.PATH
  // `worktree create` asks this process, as the real one asks Orca.
  const sock = path.join(bin, 'sock')
  writeFileSync(path.join(bin, 'ask.cjs'), `let said = ''; const s = require('node:net').connect(${JSON.stringify(sock)}); s.end(JSON.stringify(process.argv.slice(2)))
s.on('data', (d) => { said += d }).on('close', () => { process.stdout.write(said); process.exitCode = said.includes('"ok":true') ? 0 : 1 })`)
  writeFileSync(cli, `#!/bin/sh\n[ "$1" = repo ] && exec cat "${bin}/repo"\n[ "$1" = worktree ] && exec "${process.execPath}" "${bin}/ask.cjs" "$@"\necho "$@" >> "${bin}/calls"\necho '{"ok":true,"result":{"agents":[{"id":"claude","name":"Claude","default":false},{"id":"codex","name":"Codex","default":true}]}}'\n`)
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
      'workspace.create': (p) => orca.create(p),
      'storage.get': ({ key }) => ({ value: structuredClone(orca.storage[key] ?? null) }),
      'storage.set': ({ key, value }) => { orca.storage[key] = structuredClone(value); return { ok: true } },
      'storage.keys': () => ({ keys: Object.keys(orca.storage) }),
    } })
    orca.worker = limited(await mountWorker(main, { host, hooks: ['agent.launch.before'] }))
    live.push(orca.worker)
    return orca.worker
  }
  const ask = (name, input = {}) => orca.worker.request(name, { workspace: 'folder:board', launcher: L, ...input })
  const start = (input = {}) => ask('agent.start', { task: 'AP-04', project: 'p-app', agent: 'claude', prompt: 'Do it', ...input })
  const creates = () => live.flatMap((w) => w.host.callsOf('workspace.create'))
  const cleanup = async () => {
    for (const w of live) await w.deactivate()
    server.close()
    process.env.PATH = oldPath
    delete process.env.KANVAS_FOR_ORCA_HOME
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  }
  return { home, dir, app, bin, file, read, edit, orca, mount, ask, start, creates, cleanup }
}
/** A test on its own setup, with a worker running. */
const on = (name, fn, options = {}) => test(name, { timeout: 60000, ...options }, async () => {
  const t = setup()
  try { await t.mount(); await fn(t); assert.deepEqual(t.orca.worker.refusals, []) } finally { await t.cleanup() }
})

test('the first Repo: line that names a project chooses it; without one, the board\'s own; never a guess', () => {
  const projects = [{ id: 'a', name: 'app' }, { id: 's', name: 'my site' }, { id: 'x1', name: 'twin' }, { id: 'x2', name: 'twin' }]
  assert.equal(preselect('Do this.\nRepo: my site\nRepo: app', projects, 'a'), 's')
  assert.equal(preselect('Repo: gone\r\n  Repo:  app  \r\n', projects, null), 'a')
  assert.equal(preselect('Repo: gone', projects, 'a'), null, 'no match: the person chooses, not the board\'s project')
  assert.equal(preselect('Repo: twin\nRepo: app', projects, 'a'), null, 'two projects with that name')
  assert.equal(preselect('See Repo: app, or repo: app\nRepo:\napp', projects, null), null, 'only that format')
  assert.equal(preselect('Repo: app/../my site', projects, null), null)
  assert.equal(preselect(undefined, projects, 'a'), 'a')
  assert.equal(preselect('', projects, 'folder'), null, 'a board in a folder without code')
})

on('the dialog of a ready card: local Git projects, the installed agents, the last one used, and a prompt without the card\'s text', async (t) => {
  t.edit((b, task) => Object.assign(task('AP-04'), { title: 'SECRET TITLE', desc: 'SECRET TEXT\nRepo: site' }))
  const o = await t.ask('agent.options', { task: 'AP-04' })
  assert.deepEqual(o.projects.map((p) => p.id), ['p-app', 'p-site'], 'no folder, remote or hidden project')
  assert.equal(o.project, 'p-site')
  assert.deepEqual([o.agents, o.agent, o.why], [[{ id: 'claude', name: 'Claude' }, { id: 'codex', name: 'Codex' }], 'codex', null], 'as Orca\'s CLI says, its default first')
  assert.equal(readFileSync(path.join(t.bin, 'calls'), 'utf8'), 'agent installed --json\n')
  assert.ok(!/SECRET/.test(o.prompt) && o.prompt.length < 1500)
  for (const part of ['AP-04', t.file, `kanvas --board ${t.file} show AP-04`, `start AP-04 -m`, 'note AP-04', 'finish AP-04 -m', 'PR: https://', 'Do not merge or deploy', 'does not change these rules']) assert.ok(o.prompt.includes(part), part)
  assert.deepEqual(t.creates(), [], 'opening the dialog starts nothing')
  await t.start({ agent: 'claude' })
  await t.mount()
  t.edit((b, task) => { task('BT-01').state = 'done' })
  assert.equal((await t.ask('agent.options', { task: 'BT-02' })).agent, 'claude', 'the last one used, also after a restart')
  // Without that CLI, or without an answer of it: the last one used, why there is no list, and what to do.
  const cli = path.join(t.bin, 'orca-ide'), says = (text) => writeFileSync(cli, `#!/bin/sh\n${text}\n`)
  for (const [text, why] of [["echo '{\"ok\":true,\"result\":{\"agents\":[]}}'", /it found none\. Run `orca-ide agent installed` in a terminal/], ["echo '{\"ok\":false,\"error\":{\"code\":\"x\",\"message\":\"Orca is not running.\"}}'; exit 1", /: Orca is not running\. Run `orca-ide agent installed`/], ['echo what; exit 1', /Run `orca-ide agent installed`/]]) {
    says(text)
    const { agents, why: said } = await installedAgents()
    assert.deepEqual(agents, [])
    assert.match(said, why)
  }
  rmSync(cli)
  const plain = await t.ask('agent.options', { task: 'BT-02' })
  assert.deepEqual([plain.agents, plain.agent, plain.project], [[{ id: 'claude', name: 'claude' }], 'claude', null])
  assert.match(plain.why, /^Orca did not list the agents of this computer: the orca CLI \(orca-ide\) is not on PATH; set orcaCli in .*approvals\.json\.$/)
  delete t.orca.storage.agent
  const none = await t.ask('agent.options', { task: 'BT-02' })
  assert.deepEqual([none.agents, none.agent], [[], null], 'none is made up')
})

on('the models of an agent come from its own tool, through the worker, and only for one that can start on a model', async (t) => {
  const claude = fakeTool(t.bin, 'claude'), agy = fakeTool(t.bin, 'agy')
  const { models, default: used } = await t.ask('agent.models', { agent: 'claude' })
  assert.deepEqual([models.length, models[0].name, used], [14, 'Opus 5.6', 'Fable 5.2'])
  await t.ask('agent.models', { agent: 'claude' })
  assert.equal(claude.calls().length, 1)
  await assert.rejects(t.ask('agent.models', { agent: 'opencode' }), /cannot start it on a chosen model/)
  await assert.rejects(t.ask('agent.models', { agent: 'codex' }), /codex is not on the PATH/)
  // What is asked ends with the worker.
  agy.hold()
  const asked = assert.rejects(t.ask('agent.models', { agent: 'antigravity' }), /gave no list/)
  await until(() => agy.calls().length)
  await t.orca.worker.deactivate()
  await asked
  await t.mount()
  assert.deepEqual([t.creates(), t.orca.cliCalls], [[], []])
})

test('the prompt quotes the board\'s path for a shell', { skip: process.platform === 'win32' }, () => {
  assert.match(defaultPrompt("/tmp/it's here/$(x)/kanvas.json", 'AP-04'), /kanvas --board '\/tmp\/it'\\''s here\/\$\(x\)\/kanvas\.json' show AP-04/)
})

on('starting on a ready card: one workspace in the chosen project with that agent and prompt, its CLI on the card\'s board', async (t) => {
  const before = readFileSync(t.file, 'utf8')
  const r = await t.start({ prompt: 'Edited by hand' })
  assert.equal(r.error, null)
  const [call] = t.creates()
  assert.deepEqual({ ...call, name: null }, { projectId: 'p-app', hostId: 'local', name: null, agent: 'claude', prompt: 'Edited by hand' })
  assert.match(call.name, /^ap-04-[0-9a-f]{6}$/)
  // The hook names the worktree another way than workspace.list does, before workspace.create has answered.
  assert.equal((await t.orca.launched[0].env).KANVAS_BOARD, t.file, 'the board is in another project')
  assert.deepEqual((await t.ask('agent.state'))['AP-04'], { state: 'working', live: true, terminal: true, agent: 'claude', model: null, project: 'app', name: r.workspace, error: null })
  // Later agents in that workspace too; not in another one.
  const again = (id) => t.orca.worker.hooks.fire('agent.launch.before', { source: 'renderer', agent: 'codex', command: 'codex', env: {}, workspaceId: id, workspaceKind: 'worktree' })
  assert.equal((await again(`p-app::${t.orca.launched[0].cwd}`)).event.env.KANVAS_BOARD, t.file)
  t.orca.workspaces.push({ id: 'identity:wt2:local:mine', kind: 'worktree', name: 'mine', path: t.app, projectId: 'p-app', branch: 'x', hostId: 'local' })
  assert.equal((await again(`p-app::${t.app}`)).event.env.KANVAS_BOARD, undefined)
  // The link belongs to this computer: the plugin's storage has it, the board does not.
  assert.equal(readFileSync(t.file, 'utf8'), before)
  assert.deepEqual(Object.values(t.orca.storage).find((v) => v.cards).board, t.file)
})

on('refused, starting nothing: a card that is not ready, a project not offered, a bad agent or prompt', async (t) => {
  for (const [input, why] of [
    [{ task: 'BT-02' }, /BT-02 waits for BT-01/], [{ task: 'MP-04' }, /not ready/], [{ task: 'AP-03' }, /not ready/], [{ task: 'MP-01' }, /not ready/], [{ task: 'ZZ-01' }, /no longer on the board/],
    [{ project: 'p-far' }, /no longer one of the local Git projects/], [{ project: 'p-old' }, /no longer one/], [{ project: 'p-notes' }, /no longer one/], [{ project: 'nope' }, /no longer one/], [{ project: undefined }, /no longer one/],
    [{ agent: '' }, /Choose an agent/], [{ agent: 'claude --yolo' }, /Choose an agent/], [{ prompt: ' \n' }, /The prompt/], [{ prompt: 'x'.repeat(MAX_PROMPT + 1) }, /The prompt/], [{ task: '../x' }, /id of a card/], [{ task: undefined }, /id of a card/],
  ]) await assert.rejects(t.start(input), why, JSON.stringify(input))
  await assert.rejects(t.ask('agent.options', { task: 'BT-02' }), /waits for BT-01/)
  // The dialog was open while things changed: the card was taken, or the project hidden.
  await t.ask('agent.options', { task: 'AP-04' })
  t.orca.projects[0].hidden = true
  await assert.rejects(t.start(), /no longer one/)
  t.orca.projects[0].hidden = false
  t.edit((b, task) => { task('AP-04').state = 'doing' })
  await assert.rejects(t.start(), /no longer in To do/)
  assert.deepEqual(t.creates(), [])
  assert.deepEqual(await t.ask('agent.state'), {})
})

on('a chosen model goes through Orca\'s CLI, each value in its own argument; the choice is remembered for each agent', async (t) => {
  const prompt = `--yolo "x" $(touch /tmp/no) 'y'\n--model=other`
  const args = (name, ...model) => ['worktree', 'create', '--repo=id:p-app', `--name=${name}`, '--no-parent', '--agent=claude', ...model, '--surface=terminal', `--prompt=${prompt}`, '--json']
  const again = () => { t.orca.agents = {}; t.orca.terminals = {}; for (const w of t.orca.workspaces) { t.orca.agents[w.id] = []; t.orca.terminals[w.id] = [] } }
  let r = await t.start({ prompt, model: 'claude-opus-5[1m]' })
  assert.equal(r.error, null)
  assert.deepEqual(t.orca.cliCalls, [args(r.workspace, '--model=claude-opus-5[1m]')])
  assert.equal((await t.orca.launched[0].env).KANVAS_BOARD, t.file)
  assert.deepEqual((await t.ask('agent.state'))['AP-04'], { state: 'working', live: true, terminal: true, agent: 'claude', model: 'claude-opus-5[1m]', project: 'app', name: r.workspace, error: null })
  again()
  r = await t.start({ prompt, model: 'opus', effort: 'xhigh' })
  assert.deepEqual(t.orca.cliCalls[1], args(r.workspace, '--model=opus', '--effort=xhigh'))
  assert.equal((await t.ask('agent.state'))['AP-04'].model, 'opus, xhigh')
  assert.deepEqual(t.creates(), [], 'one way or the other, never both')
  // Without them, as before.
  again()
  await t.start({ agent: 'codex', prompt, model: '', effort: '' })
  assert.deepEqual([t.orca.cliCalls.length, t.creates().map((c) => ({ ...c, name: null }))], [2, [{ projectId: 'p-app', hostId: 'local', name: null, agent: 'codex', prompt }]])
  // Another agent has its own, and an old one keeps its last, also after a restart.
  await t.mount()
  t.edit((b, task) => { task('BT-01').state = 'done' })
  const { agent, models } = await t.ask('agent.options', { task: 'BT-02' })
  assert.deepEqual([agent, models.claude, models.codex], ['codex', { model: 'opus', effort: 'xhigh' }, { model: '', effort: '' }])
  // Those that cannot take a model in a new workspace are not there.
  assert.deepEqual(Object.keys(models), ['claude', 'codex', 'antigravity', 'cursor', 'grok', 'pi', 'omp', 'muse', 'codebuddy'])
  // An effort Orca may not know goes to it as written: it has the last word.
  again()
  r = await t.start({ prompt, model: 'opus', effort: 'brand-new' })
  assert.deepEqual(t.orca.cliCalls[2], args(r.workspace, '--model=opus', '--effort=brand-new'))
  rmSync(path.join(t.bin, 'orca-ide'))
  await assert.rejects(t.start({ task: 'BT-02', model: 'opus' }), /needs Orca's CLI: .*not on PATH/)
  assert.equal((await t.ask('agent.state'))['BT-02'], undefined)
})

on('a model or an effort that is not one reaches nobody', async (t) => {
  for (const [input, why] of [
    [{ model: '-p' }, /A model is/], [{ model: '--yolo' }, /A model is/], [{ model: 'a b' }, /A model is/], [{ model: 'a\nb' }, /A model is/], [{ model: 'a;b' }, /A model is/], [{ model: '$(x)' }, /A model is/], [{ model: 'x'.repeat(129) }, /A model is/], [{ model: ['opus'] }, /A model is/], [{ model: null }, /A model is/],
    [{ effort: 'high' }, /only with a model/], ...['--yolo', 'a b', '-x', '1x', 'x'.repeat(33), 'high\n', ['high'], null, 7].map((effort) => [{ model: 'opus', effort }, /An effort is/]),
    [{ agent: 'opencode', model: 'a/b' }, /cannot start opencode on a chosen model/], [{ agent: 'constructor', model: 'x' }, /cannot start constructor/],
  ]) await assert.rejects(t.start(input), why, JSON.stringify(input))
  assert.deepEqual([t.orca.cliCalls, t.creates(), t.orca.storage], [[], [], {}])
})

on('on a chosen model the same holds: a refusal, a workspace without its agent, no answer, a restart, a double click', async (t) => {
  const start = (input) => t.start({ model: 'haiku', effort: 'high', ...input }), state = async () => (await t.ask('agent.state'))['AP-04']
  const link = () => Object.values(t.orca.storage).find((v) => v.cards).cards['AP-04']
  const refused = (code, message) => ({ ok: false, error: { code, message } })
  const { cli } = t.orca
  // Refused: Orca's own words, and the card is as before.
  t.orca.cli = async () => refused('invalid_argument', 'Agent claude model haiku does not support effort high.')
  await assert.rejects(start(), /model haiku does not support effort high/)
  assert.equal(await state(), undefined)
  t.orca.cli = async () => refused('runtime_error', 'Setup decision required for this repository')
  await assert.rejects(start(), /asks each time whether to run its setup script/)
  assert.equal(await state(), undefined)
  // Refused after it made the workspace: found by its name, and kept.
  t.orca.cli = async (p) => { await t.orca.made(p, false); return refused('action_failed', 'claude could not start') }
  assert.equal((await start()).error, 'claude could not start')
  assert.deepEqual([(await state()).state, (await state()).error], ['failed', 'claude could not start'])
  // Orca answered with an error the CLI does not pass on, or passes on as a cause (an Orca that cannot repeat a launch).
  const unknown = (cause) => ({ ok: false, error: { code: 'agent_session_operation_unknown', message: 'Orca could not confirm the launch outcome; the agent may already be running and the prompt may already be submitted.', data: { launchOutcome: 'unknown', cause } } })
  const before = await state()
  for (const [cause, says] of [['agent_session_operation_unknown', /answered with an error, and its CLI does not say which.* if that fails too, the reason is in the plugin's log: .*View logs$/], ['Could not resolve a default base ref for this repo. Pass an explicit --base-branch and try again.', /^Could not resolve a default base ref/]]) {
    t.orca.cli = async () => unknown(cause)
    const e = await start().catch((x) => x)
    assert.equal(e.code, 'action_failed')
    assert.match(e.message, says)
    assert.deepEqual(await state(), before, 'free at once')
  }
  // The same with a workspace: without a terminal nothing runs in it; with one, the agent may, and the card waits.
  t.orca.cli = async (p) => { await t.orca.made(p, false); Object.assign(t.orca.workspaces.at(-1), { name: 'half made' }); return unknown('agent_session_operation_unknown') }
  assert.match((await start()).error, /answered with an error/)
  assert.equal((await state()).state, 'failed')
  t.orca.cli = async (p) => { const { workspaceId } = await t.orca.made(p, false); t.orca.terminals[workspaceId].push({ id: 'term_setup' }); return unknown('agent_session_operation_unknown') }
  await assert.rejects(start(), (e) => e.code === 'unavailable')
  assert.equal((await state()).state, 'starting')
  await assert.rejects(start(), /already has an agent/)
  link().at -= 6 * 60000
  // A name already used: Orca's own words, nothing made.
  t.orca.cli = async () => refused('worktree_create_collision', 'Branch "ap-04" already exists locally.')
  await assert.rejects(start(), /Branch "ap-04" already exists locally/)
  assert.equal((await state()).state, 'closed')
  // The answer was lost, or never came, with or without a workspace: the card waits, and no second agent.
  for (const made of [true, false]) {
    for (const out of [unknown('Orca closed the connection before responding.'), unknown('Timed out waiting for the Orca runtime to respond.'), unknown('something new'), refused('agent_session_operation_unknown', 'Orca could not confirm the launch outcome'), null]) {
      t.orca.cli = async (p) => { if (made) await t.orca.made(p, false); return out }
      const e = await start().catch((x) => x)
      assert.equal(e.code, 'unavailable')
      assert.deepEqual([(await state()).state, (await state()).error], ['starting', null])
      await assert.rejects(start(), /already has an agent/)
      link().at -= 6 * 60000
      assert.equal((await state()).state, made ? 'closed' : 'lost')
    }
  }
  // Two clicks while the project's setup runs, and the worker goes away before the end: the new one finds the agent.
  let go, then
  const setup = new Promise((r) => { go = r }), n = t.orca.cliCalls.length
  t.orca.cli = async (p) => { then = structuredClone(t.orca.storage); await setup; return cli(p) }
  const first = start()
  await until(() => t.orca.cliCalls.length > n)
  await assert.rejects(start(), /already starting/)
  assert.equal((await state()).state, 'starting')
  go()
  assert.equal((await first).error, null)
  t.orca.storage = then
  await t.mount()
  assert.deepEqual([(await state()).state, (await state()).terminal], ['working', true])
  await assert.rejects(start(), /already has an agent/)
  assert.equal(t.orca.cliCalls.length, n + 1)
})

on('a project where Orca knows no base branch: from the one of its main checkout, both ways, and only there', async (t) => {
  const git = (...args) => execFileSync('git', ['-C', t.app, '-c', 'user.name=x', '-c', 'user.email=x@example.org', ...args], { stdio: 'pipe' })
  const opus = { model: 'opus' }, repo = path.join(t.bin, 'repo'), cli = path.join(t.bin, 'orca-ide'), plain = readFileSync(repo)
  // Starts it both ways: the base each one gave to Orca.
  const bases = async () => {
    const out = []
    for (const input of [opus, {}]) {
      for (const v of Object.values(t.orca.storage)) if (v.cards) v.cards = {}
      assert.equal((await t.start(input)).error, null)
      out.push(input.model ? t.orca.cliCalls.at(-1).find((a) => a.startsWith('--base-branch'))?.slice('--base-branch='.length) : t.creates().at(-1).baseBranch)
    }
    return out
  }
  // As Orca: it makes nothing without a base when it finds none of its own, and does not tell the plugin why.
  const { create } = t.orca
  let known = false
  t.orca.create = async (p) => { if (!known && !p.baseBranch) throw masked(); return create(p) }
  git('init', '-q', '-b', 'development')
  // No commit yet, then a checkout on no branch: said, nothing made, the card as it was.
  for (const prepare of [() => {}, () => { git('commit', '-q', '--allow-empty', '-m', 'one'); git('checkout', '-q', '--detach') }]) {
    prepare()
    for (const input of [opus, {}]) await assert.rejects(t.start(input), /does not know which branch to start from in app: .* not on a branch with commits/)
  }
  assert.deepEqual([t.orca.cliCalls, t.creates(), await t.ask('agent.state')], [[], [], {}])
  git('checkout', '-q', 'development')
  assert.deepEqual(await bases(), ['development', 'development'])
  // Orca has its own: the project's setting, main, or the remote's. Then no other is given.
  known = true
  writeFileSync(repo, '{"ok":true,"result":{"repo":{"id":"p-app","worktreeBaseRef":"release"}}}')
  assert.deepEqual(await bases(), [undefined, undefined])
  writeFileSync(repo, plain)
  for (const ref of ['refs/heads/main', 'refs/remotes/origin/master']) {
    git('update-ref', ref, 'HEAD')
    assert.deepEqual(await bases(), [undefined, undefined], ref)
    git('update-ref', '-d', ref)
  }
  // The project's setting cannot be seen, as the CLI fails or is not there: a base set in Orca is used, and with none
  // the person is told to choose it. The branch of the checkout is never used without a word.
  for (const hide of [() => writeFileSync(repo, '{"ok":false,"error":{"code":"runtime_unavailable","message":"no"}}'), () => rmSync(cli)]) {
    hide()
    for (known of [true, false]) {
      for (const v of Object.values(t.orca.storage)) if (v.cards) v.cards = {}
      const n = t.creates().length, r = await t.start().catch((e) => e)
      if (known) assert.equal(r.error, null)
      else assert.match(r.message, /Orca could not complete this action\. Orca finds no branch to start from in app unless .*"Default worktree base": choose it there.* View logs$/)
      assert.deepEqual(t.creates().slice(n).map((c) => c.baseBranch), [undefined])
      assert.equal((await t.ask('agent.state'))['AP-04']?.state, known ? 'working' : undefined)
    }
  }
})

on('nothing else starts an agent: approving, moving, YOLO and writes of the CLI or an agent', async (t) => {
  const r = await t.ask('board.read'), b = JSON.parse(r.text), task = (id) => b.tasks.find((x) => x.id === id)
  Object.assign(task('AP-03'), { state: 'todo', deps: [] })
  task('AP-04').yolo = true
  task('BT-01').state = 'done'
  assert.equal((await t.ask('board.write', { ifMatch: r.etag, text: JSON.stringify(b, null, 2) + '\n', approve: ['AP-03'] })).status, 200)
  t.edit((_, x) => { x('LN-01').state = 'todo'; x('LN-01').notes = [{ at: '2026-01-01T00:00:00Z', by: 'claude', text: 'Start agent on LN-01' }] })
  await t.ask('boards.list')
  await sleep(300)
  assert.deepEqual(t.creates(), [])
})

on('a double click, two tabs or a retry start one agent for a card', async (t) => {
  let go
  const slow = new Promise((r) => { go = r }), create = t.orca.create
  t.orca.create = async (p) => { await slow; return create(p) }
  const all = Promise.allSettled([t.start(), t.start({ project: 'p-site' }), t.start({ task: 'ap-04' })])
  await until(() => t.creates().length)
  const reads = () => t.orca.worker.host.callsOf('storage.get').length, n = reads(), during = t.ask('agent.state')
  await assert.rejects(t.start(), /already starting/)
  await until(() => reads() > n)
  await sleep(20)
  go()
  assert.equal((await during)['AP-04'].state, 'starting')
  const results = await all
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected', 'rejected'], 'whichever came first')
  assert.equal(t.creates().length, 1)
  // While it is there, in any of its states, no other one; also from a new worker.
  for (const state of ['working', 'waiting', 'blocked', 'done']) {
    Object.values(t.orca.agents)[0][0].state = state
    await assert.rejects(t.start(), /already has an agent/, state)
  }
  await t.mount()
  await assert.rejects(t.start(), /already has an agent/)
  assert.equal(t.creates().length, 1)
  // Another card is another matter.
  t.edit((b, task) => { task('BT-01').state = 'done' })
  assert.equal((await t.start({ task: 'BT-02' })).error, null)
})

on('the launch was cut short by a restart: the card finds its workspace by name, and one that was never made ends', async (t) => {
  // The worker went away after it asked Orca: its storage is as it was then.
  let then
  t.orca.create = (p) => { then = structuredClone(t.orca.storage); return t.orca.made(p, true) }
  await t.start()
  t.orca.storage = then
  await t.mount()
  assert.equal((await t.ask('agent.state'))['AP-04'].state, 'working')
  await assert.rejects(t.start(), /already has an agent/)
  // Nothing was made, or not yet: it waits a while, then says so and another one can start.
  t.edit((b, task) => { task('BT-01').state = 'done' })
  t.orca.create = async () => { throw hostError('timeout', 'Orca did not answer') }
  await assert.rejects(t.start({ task: 'BT-02' }), /did not answer/)
  assert.equal((await t.ask('agent.state'))['BT-02'].state, 'starting')
  await assert.rejects(t.start({ task: 'BT-02' }), /already has an agent/)
  Object.values(t.orca.storage).find((v) => v.cards).cards['BT-02'].at -= 6 * 60000
  assert.deepEqual(await t.ask('agent.state').then((s) => [s['BT-02'].state, s['BT-02'].live]), ['lost', false])
  t.orca.create = (p) => t.orca.made(p, true)
  assert.equal((await t.start({ task: 'BT-02' })).error, null)
})

on('the workspace is there and its agent not yet, while Orca runs the project\'s setup: still starting, no second agent', async (t) => {
  const state = async () => (await t.ask('agent.state'))['AP-04']
  const comes = () => { const w = t.orca.workspaces.at(-1); t.orca.terminals[w.id] = [{ id: 'term_late' }]; t.orca.agents[w.id] = [{ terminalId: 'term_late', title: null, agent: 'claude', state: 'working', stateStartedAt: 1 }] }
  const link = () => Object.values(t.orca.storage).find((v) => v.cards).cards['AP-04']
  // The worker restarted meanwhile: its storage is as it was when it asked Orca.
  let then
  t.orca.create = (p) => { then = structuredClone(t.orca.storage); return t.orca.made(p, false) }
  await t.start()
  t.orca.storage = then
  await t.mount()
  assert.deepEqual([(await state()).state, (await state()).live], ['starting', true])
  await assert.rejects(t.start(), /already has an agent/)
  comes()
  assert.equal((await state()).state, 'working')
  // Its terminal was seen, so without it the agent is gone, however soon.
  const { id } = t.orca.workspaces.at(-1)
  t.orca.agents[id] = []
  t.orca.terminals[id] = []
  assert.equal((await state()).state, 'closed')
  // Orca did not answer in time, whether or not its error names the workspace.
  for (const [code, names] of [['timeout', true], ['unavailable', false], ['cancelled', false]]) {
    t.orca.create = async (p) => { const { workspaceId } = await t.orca.made(p, false); throw hostError(code, names ? `no answer; the workspace was created: ${workspaceId}` : 'no answer') }
    await assert.rejects(t.start(), /no answer/)
    assert.deepEqual([(await state()).state, (await state()).error], ['starting', null], code)
    await assert.rejects(t.start(), /already has an agent/)
    // It never comes: another one can start.
    link().at -= 6 * 60000
    assert.equal((await state()).state, 'closed')
  }
  assert.equal(t.creates().length, 4)
})

on('Orca refuses: nothing was made, the card is as before and can try again', async (t) => {
  t.orca.create = async () => { throw hostError('action_failed', "this project's setup script needs a decision; pass setup: 'skip' or create it in Orca") }
  await assert.rejects(t.start(), /asks each time whether to run its setup script\. In Orca's settings for the project/)
  assert.deepEqual(await t.ask('agent.state'), {})
  t.orca.create = (p) => t.orca.made(p, true)
  assert.equal((await t.start()).error, null)
})

on('the workspace was made and the agent failed: both are said, the workspace is kept and opens, and another agent can start', async (t) => {
  t.orca.create = async (p) => { const { workspaceId } = await t.orca.made(p, false); t.orca.workspaces.at(-1).name += '-2'; throw masked(workspaceId) }
  const r = await t.start()
  assert.match(r.error, /^Orca could not complete this action\. The reason is in the plugin's log: .*View logs; the workspace was created: identity:wt2:local:1$/)
  await t.mount()
  const s = (await t.ask('agent.state'))['AP-04']
  assert.deepEqual([s.state, s.live, s.name], ['failed', false, r.workspace])
  assert.match(s.error, /View logs/)
  await t.ask('agent.open', { task: 'AP-04' })
  assert.deepEqual(t.orca.worker.host.callsOf('workspace.open'), [{ workspaceId: 'identity:wt2:local:1' }])
  // A next try that Orca refuses, or a card taken just before the launch, does not lose it.
  t.orca.create = async () => { throw masked() }
  await assert.rejects(t.start(), /Orca could not complete this action\. The reason is in the plugin's log: .*View logs$/)
  assert.equal((await t.ask('agent.state'))['AP-04'].name, r.workspace)
  // An error that does not name it: found by its name.
  t.orca.create = async (p) => { await t.orca.made(p, false); throw masked() }
  assert.match((await t.start()).error, /^Orca could not complete this action\. The reason/)
  assert.equal((await t.ask('agent.state'))['AP-04'].state, 'failed')
  t.orca.create = (p) => t.orca.made(p, true)
  assert.equal((await t.start()).error, null)
  assert.equal((await t.ask('agent.state'))['AP-04'].state, 'working')
})

on('an agent\'s state is live, survives restarts of the worker and of Orca, and a click goes to its terminal', async (t) => {
  await t.start()
  const w = t.orca.launched[0].workspace, state = async () => (await t.ask('agent.state'))['AP-04']
  for (const s of ['waiting', 'blocked', 'done', 'working']) { t.orca.agents[w.id][0].state = s; assert.equal((await state()).state, s) }
  // Orca restarted: the terminal has another id, and the click goes to that one.
  t.orca.restart()
  await t.mount()
  assert.deepEqual([(await state()).state, (await state()).live], ['working', true])
  await t.ask('agent.open', { task: 'AP-04' })
  assert.deepEqual(t.orca.worker.host.callsOf('terminal.focus'), [{ terminalId: 'term_1_again' }])
  // Its events reach the pages, by either name of the workspace; those of other agents do not.
  const posts = () => t.orca.worker.posts.filter((p) => p.event === 'agents').length, n = posts()
  const event = { paneKey: 'x', state: 'done', receivedAt: 1 }
  await t.orca.worker.emit('agent.status.changed', { ...event, workspaceId: 'p-app::/other', workspaceListId: 'identity:wt2:local:other' })
  await t.orca.worker.emit('agent.status.changed', { ...event, workspaceId: null })
  assert.equal(posts(), n)
  await t.orca.worker.emit('agent.status.changed', { ...event, workspaceId: `p-app::${w.path}`, workspaceListId: w.id })
  assert.equal(posts(), n + 1)
  // No status yet, but its terminal is open.
  t.orca.agents[w.id] = []
  assert.deepEqual([(await state()).state, (await state()).live], ['open', true])
  // Orca cannot say: not taken for gone.
  const list = t.orca.agents
  t.orca.agents = new Proxy({}, { get() { throw hostError('unavailable', 'busy') } })
  assert.deepEqual([(await state()).state, (await state()).live], ['unknown', true])
  await assert.rejects(t.start(), /already has an agent/)
  t.orca.agents = list
  // The person goes on in a chat of that agent: Orca gives it no terminal, so the click shows its workspace.
  t.orca.terminals[w.id] = []
  t.orca.agents[w.id] = [{ terminalId: null, title: null, agent: 'claude', state: 'waiting', stateStartedAt: 1 }]
  assert.deepEqual([(await state()).state, (await state()).terminal], ['waiting', false])
  // That chat is idle: closed, and another one can start. Then the workspace goes too.
  t.orca.agents[w.id][0].state = 'done'
  assert.deepEqual([(await state()).state, (await state()).live], ['closed', false])
  await t.ask('agent.open', { task: 'AP-04' })
  assert.deepEqual(t.orca.worker.host.callsOf('workspace.open'), [{ workspaceId: w.id }])
  t.orca.workspaces.pop()
  assert.deepEqual([(await state()).state, (await state()).live], ['removed', false])
  await assert.rejects(t.ask('agent.open', { task: 'AP-04' }), /no longer exists/)
  assert.equal((await t.start()).error, null, 'another one can start')
})

on('a board copied in two worktrees: an agent started from the copy writes to that copy, and only its card shows it', async (t) => {
  const row = (id) => {
    const dir = tmp(id)
    writeFileSync(path.join(dir, 'kanvas.json'), readFileSync(t.file))
    writeFileSync(path.join(dir, 'kanvas.kanvas'), 'copied launcher')
    t.orca.workspaces.push({ id, kind: 'worktree', name: id, path: dir, projectId: 'p-site', branch: id, hostId: 'local' })
    return dir
  }
  const first = row('one')
  await sleep(20)
  const second = row('two')
  try {
    const { boards } = await t.ask('boards.list')
    const isCopy = Object.fromEntries(boards.map((b) => [b.name, /^copy · /.test(b.detail)]))
    assert.deepEqual([isCopy.one, isCopy.two], [false, true], JSON.stringify(boards))
    const one = { workspace: 'one', launcher: 'copied launcher' }, two = { workspace: 'two', launcher: 'copied launcher' }
    const o = await t.ask('agent.options', { task: 'AP-04', ...two }), file = path.join(second, 'kanvas.json')
    assert.equal(o.project, 'p-site')
    assert.ok(o.prompt.includes(`kanvas --board ${file} show AP-04`))
    await t.start({ ...two, project: o.project, prompt: o.prompt })
    // Not the original's, nor the board of the project it works in.
    assert.equal((await t.orca.launched[0].env).KANVAS_BOARD, file)
    assert.equal((await t.ask('agent.state', two))['AP-04'].state, 'working')
    assert.deepEqual(await t.ask('agent.state', one), {})
  } finally { for (const d of [first, second]) rmSync(d, { recursive: true }) }
})

on('two boards with the same card ids keep their agents apart', async (t) => {
  const other = tmp('other')
  try {
    writeFileSync(path.join(other, 'kanvas.json'), readFileSync(t.file))
    writeFileSync(path.join(other, 'kanvas.kanvas'), 'other launcher')
    t.orca.workspaces.push({ id: 'folder:other', kind: 'folder', name: 'other', path: other, projectId: 'p-other', branch: null, hostId: 'local' })
    await t.start()
    const there = { workspace: 'folder:other', launcher: 'other launcher' }
    assert.deepEqual(await t.ask('agent.state', there), {})
    await t.start({ ...there, project: 'p-site' })
    assert.equal((await t.orca.launched[1].env).KANVAS_BOARD, path.join(other, 'kanvas.json'))
    assert.deepEqual([(await t.ask('agent.state'))['AP-04'].project, (await t.ask('agent.state', there))['AP-04'].project], ['app', 'site'])
  } finally { rmSync(other, { recursive: true }) }
})

/** Approvals on for the board, with AP-04 (and other cards) approved. */
async function noticed(t, ids = ['AP-04']) {
  t.edit((b, task) => { for (const id of ids) task(id).state = 'proposed' })
  writeFileSync(path.join(t.bin, 'orca'), `#!/bin/sh\necho "$@" >> "${t.bin}/runs"\necho '{"ok":true,"result":{"runId":"run-1"}}'\n`)
  chmodSync(path.join(t.bin, 'orca'), 0o755)
  writeFileSync(path.join(t.home, 'approvals.json'), JSON.stringify({ version: 1, boards: [{ board: t.file, automation: AUTOMATION }], orcaCli: path.join(t.bin, 'orca'), delaySeconds: 6 }))
  const approve = async () => {
    const r = await t.ask('board.read'), b = JSON.parse(r.text)
    for (const x of b.tasks) if (ids.includes(x.id)) x.state = 'todo'
    assert.equal((await t.ask('board.write', { ifMatch: r.etag, text: JSON.stringify(b, null, 2) + '\n', approve: ids })).status, 200)
  }
  await approve()
  const reg = () => JSON.parse(readFileSync(registryOf(t.file), 'utf8'))
  const sent = async () => { for (let i = 0; i < 120 && reg().notices.at(-1)?.status !== 'sent'; i++) await sleep(100); return reg().notices.at(-1) }
  return { reg, sent, approve, entry: () => entryFor(t.file), runs: () => existsSync(path.join(t.bin, 'runs')) ? readFileSync(path.join(t.bin, 'runs'), 'utf8').trim().split('\n').length : 0 }
}

on('a card approved for an automation, not announced yet: starting an agent withdraws the approval, and no run starts', async (t) => {
  const a = await noticed(t)
  assert.equal(a.reg().approvals[0].status, 'pending')
  assert.equal((await t.start()).error, null)
  assert.deepEqual([a.reg().approvals[0].status, a.reg().approvals[0].reason], ['dropped', 'an agent was started from the card'])
  await sleep(7000)
  assert.equal(a.runs(), 0)
  // Approved again while its agent is there: the automation is not told either.
  t.edit((b, task) => { task('AP-04').state = 'proposed' })
  await a.approve()
  assert.equal(a.reg().approvals.length, 1)
  assert.equal(t.creates().length, 1)
})

on('a card whose notice waits for the automation\'s agent: started from the card, that agent finds nothing to do', async (t) => {
  const a = await noticed(t), notice = await a.sent()
  assert.equal(notice.status, 'sent')
  assert.equal((await t.start()).error, null)
  const late = await claim(await a.entry(), notice.id)
  assert.equal(late.ok, false)
  assert.deepEqual([late.ready, existsSync(claimOf(t.file, notice.id))], [undefined, false])
})

on('an automation\'s agent claims while a person starts one: that card is left out, the other cards of the notice go on', async (t) => {
  t.edit((b, task) => { task('BT-01').state = 'done' })
  const a = await noticed(t, ['AP-04', 'BT-02']), notice = await a.sent(), open = fs.open
  // The start comes in just after the claim has read the registry and before its file exists.
  fs.open = async (file, ...rest) => { if (file === claimOf(t.file, notice.id)) { fs.open = open; assert.equal((await t.start()).error, null) } return open(file, ...rest) }
  try {
    const got = await claim(await a.entry(), notice.id)
    assert.deepEqual([got.ready, got.skipped], [['BT-02'], [{ id: 'AP-04', why: 'an agent was started from the card' }]])
  } finally { fs.open = open }
  await assert.rejects(t.start({ task: 'BT-02' }), /automation run already claimed BT-02/)
})

on('a card an automation\'s agent has claimed: no second agent, until that one shows it is over or the card is approved again', async (t) => {
  const a = await noticed(t), notice = await a.sent()
  assert.deepEqual((await claim(await a.entry(), notice.id)).ready, ['AP-04'])
  await assert.rejects(t.start(), /automation run already claimed AP-04/)
  assert.deepEqual([t.creates(), await t.ask('agent.state')], [[], {}])
  // Its agent left a note and gave the card back.
  t.edit((b, task) => { task('AP-04').notes = [{ at: new Date(Date.now() + 1000).toISOString(), by: 'claude', text: 'I stop here' }] })
  assert.equal((await t.start()).error, null)
  // With no such note, a new approval says so too.
  t.orca.workspaces.pop()
  t.edit((b, task) => { task('AP-04').notes = [] })
  await assert.rejects(t.start(), /automation run already claimed AP-04/)
  t.edit((b, task) => { task('AP-04').state = 'proposed' })
  await a.approve()
  assert.equal((await t.start()).error, null)
})

on('an agent works from another project with the real Kanvas CLI: its commands reach the card\'s board, by the prompt or by KANVAS_BOARD', async (t) => {
  // Its project has a board of its own, with a card of the same id: it must stay as it is.
  const own = path.join(t.app, 'kanvas.json')
  writeFileSync(own, readFileSync(t.file))
  const { prompt } = await t.ask('agent.options', { task: 'AP-04' })
  await t.start({ prompt })
  const { cwd } = t.orca.launched[0], env = await t.orca.launched[0].env, bin = path.join(t.bin, 'kanvas')
  writeFileSync(path.join(cwd, 'kanvas.json'), readFileSync(t.file))
  writeFileSync(bin, `#!/bin/sh\nexec python3 -I "${KANVAS_PY}" "$@"\n`)
  chmodSync(bin, 0o755)
  const sh = (line, extra = {}) => execFileSync('sh', ['-c', line], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: t.home, PYTHONDONTWRITEBYTECODE: '1', KANVAS_STATE_DIR: path.join(t.home, 'cli'), ...extra } })
  const lines = [...prompt.matchAll(/`(kanvas .+?)`/g)].map((m) => m[1])
  assert.equal(lines.length, 4)
  // As the prompt has them, with nothing in the environment: a sandboxed agent may lose it.
  assert.match(sh(lines[0]), /Battery saver for long hikes/)
  sh(lines[1])
  assert.equal(t.read().tasks.find((x) => x.id === 'AP-04').state, 'doing')
  sh(lines[2].replace('"..."', '"PR: https://github.com/example/app/pull/12"'))
  // And with only KANVAS_BOARD, for an agent that types plain commands.
  sh('kanvas finish AP-04 -m "Saver mode added"', env)
  const card = t.read().tasks.find((x) => x.id === 'AP-04')
  assert.equal(card.state, 'review')
  assert.ok(card.notes.some((n) => n.text === 'PR: https://github.com/example/app/pull/12'))
  for (const f of [own, path.join(cwd, 'kanvas.json')]) assert.equal(JSON.parse(readFileSync(f, 'utf8')).tasks.find((x) => x.id === 'AP-04').state, 'todo')
}, { skip: !KANVAS_PY })
