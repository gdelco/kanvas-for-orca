// `orca plugin test .`: the models and efforts of each agent (models.mjs), as stand-ins of their tools say them
// (tools.mjs). No real tool runs.
import { assert, test } from 'orca/testing'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { limits, modelLists, stopTools, TOOLS } from '../models.mjs'
import { claudeSays, codexSays, fakeTool, LOGIN, SAID, script } from './tools.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const usual = { ...limits }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const gone = (pid) => { try { process.kill(pid, 0); return false } catch { return true } }
/** A test with only stand-ins on PATH. */
const on = (name, fn) => test(name, { skip: process.platform === 'win32', timeout: 30000 }, async () => {
  const bin = realpathSync(mkdtempSync(path.join(tmpdir(), 'kanvas-tools-'))), { PATH, TMPDIR } = process.env
  Object.assign(process.env, { PATH: [bin, '/usr/bin', '/bin'].join(path.delimiter), TMPDIR: bin })
  try {
    await fn(bin, modelLists())
    assert.deepEqual(readdirSync(bin).filter((x) => x.startsWith('kanvas-models-')), [], 'its folder is gone')
  } finally {
    Object.assign(limits, usual)
    process.env.PATH = PATH
    if (TMPDIR == null) delete process.env.TMPDIR; else process.env.TMPDIR = TMPDIR
    rmSync(bin, { recursive: true, force: true })
  }
})
const ids = ({ models }) => models.map((x) => x.id)

on('each agent\'s list, as its own tool gives it: names, the efforts of each model, and what it uses by default', async (bin, ask) => {
  const tools = Object.fromEntries(Object.keys(SAID).map((name) => [name, fakeTool(bin, name)]))
  const claude = await ask('claude')
  assert.equal(claude.default, 'Fable 5.2', 'as its settings have it, not the one it recommends')
  assert.equal(claude.models.length, 14)
  assert.deepEqual(claude.models[0], { id: 'claude-opus-5-6', name: 'Opus 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], aka: ['opus'] })
  assert.deepEqual(claude.models.find((x) => x.name === 'Haiku 4.5'), { id: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', efforts: [], aka: [] })
  assert.deepEqual(claude.models.at(-1).efforts, ['low', 'medium', 'high', 'max'])
  const codex = await ask('codex')
  assert.equal(codex.default, 'GPT-6-Astra')
  assert.equal(codex.models.length, 9)
  assert.deepEqual([codex.models[0], codex.models.at(-1)], [{ id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], aka: [] }, { id: 'gpt-5.5', name: 'GPT-5.5', efforts: ['low', 'medium', 'high', 'xhigh'], aka: [] }])
  assert.deepEqual(await ask('antigravity'), { models: [['gemini-4-neon-high', 'Gemini Neon (High)'], ['gemini-4-neon-low', 'Gemini Neon (Low)'], ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)']].map(([id, name]) => ({ id, name, efforts: [], aka: [] })), default: null })
  const cursor = await ask('cursor')
  assert.deepEqual(cursor.models.map((x) => [x.id, x.name]), [['auto', 'Auto'], ['sonnet-5.6', 'Sonnet 5.6'], ['sonnet-5.6-thinking', 'Sonnet 5.6 (Thinking)'], ['plain-id', 'plain-id']])
  assert.deepEqual(ids(await ask('grok')), ['grok-9', 'grok-9-fast'])
  assert.deepEqual((await ask('omp')).models.map((x) => [x.id, x.name]), [['openai/gpt-6-sol', 'GPT-6-Sol'], ['local/tiny', 'local/tiny']])
  assert.deepEqual(ids(await ask('pi')), ['anthropic/opus-5.6', 'openai/gpt-6-sol'])
  // No command lists the models of these; another agent takes none.
  assert.deepEqual([await ask('muse'), await ask('codebuddy')], [{ models: [], default: null }, { models: [], default: null }])
  for (const a of ['opencode', 'constructor', '__proto__', '../x', '', undefined, ['claude']]) await assert.rejects(ask(a), /cannot start it on a chosen model/, String(a))

  // How each one was asked: once, in an empty folder of its own, without what Orca sets for this worker, and no prompt.
  for (const [name, tool] of Object.entries(tools)) {
    assert.equal(tool.calls().length, 1, name)
    assert.match(tool.saw('cwd'), /\/kanvas-models-\w+\n$/)
    assert.ok(!existsSync(tool.saw('cwd').trim()))
    assert.ok(!/^ELECTRON_RUN_AS_NODE=/m.test(tool.saw('env')))
    if (!['claude', 'codex'].includes(name)) assert.equal(tool.saw('in'), '', `${name} is sent nothing`)
  }
  assert.equal(tools.claude.calls()[0], '-p --input-format stream-json --output-format stream-json --verbose --strict-mcp-config --no-session-persistence --settings {"disableAllHooks":true}')
  assert.deepEqual(tools.claude.saw('in').trim().split('\n').map((l) => [JSON.parse(l).type, JSON.parse(l).request.subtype]), [['control_request', 'list_models'], ['control_request', 'get_settings']])
  assert.equal(tools.codex.calls()[0], 'app-server -c features.plugins=false')
  assert.deepEqual(tools.codex.saw('in').trim().split('\n').map((l) => JSON.parse(l).method), ['initialize', 'initialized', 'model/list', 'config/read'])
  assert.deepEqual([tools.agy.calls()[0], tools['cursor-agent'].calls()[0], tools.grok.calls()[0], tools.omp.calls()[0], tools.pi.calls()[0]], ['--log-file /dev/null models', '--list-models', 'models', 'models --json', '--list-models'])
})

on('the default of a person who chose none, or one that is not in the list', async (bin, ask) => {
  const { data } = JSON.parse(SAID.codex.trim().split('\n').at(-1)).result
  fakeTool(bin, 'codex', codexSays(data, null))
  fakeTool(bin, 'claude', claudeSays([{ value: 'opus', resolvedModel: 'x', displayName: 'Opus' }], 'claude-own-1'))
  assert.deepEqual([(await ask('codex')).default, (await ask('claude')).default], ['GPT-6.1-Sol', 'claude-own-1'])
  fakeTool(bin, 'codex', codexSays(data, 'my-own'))
  assert.equal((await modelLists()('codex')).default, 'my-own')
})

on('a Claude model is the exact version its row names, once, with the short names that mean it today', async (bin, ask) => {
  const row = (value, displayName, resolvedModel) => ({ value, displayName, resolvedModel, supportsEffort: true, supportedEffortLevels: ['high'] })
  fakeTool(bin, 'claude', claudeSays([row('new', 'New 9', 'claude-new-9'), row('best', 'Best (New 9)', 'claude-new-9'), row('claude-new-9', 'New 9 again', 'claude-new-9'), row('plain', 'Plain'),
    row('flag', 'Flag', '--yolo'), row('spaced', 'Spaced', 'a b'), row('number', 'Number', 7), row('--bad', 'Bad name', 'claude-ok-1'), row('--bad', 'All bad', '--bad')], 'claude-new-9'))
  const { models, default: used } = await ask('claude')
  assert.deepEqual(models.map((x) => [x.id, x.name, x.aka]), [['claude-new-9', 'New 9', ['new', 'best']], ['plain', 'Plain', []], ['flag', 'Flag', []], ['spaced', 'Spaced', []], ['number', 'Number', []], ['claude-ok-1', 'Bad name', []]])
  assert.equal(used, 'New 9')
})

on('no list: the tool\'s own reason, short, and never what it said in confidence', async (bin, ask) => {
  const cases = [
    ['cursor', 'cursor-agent', { fail: LOGIN }, /^Authentication required\. Run 'agent login'/],
    ['claude', 'claude', { fail: '\x1b[31mError: \x1b[0mNot logged in\u202e\n    at x (y.js:1)\n' }, /^Not logged in$/],
    ['claude', 'claude', { out: claudeSays([]) }, /^claude gave no list of models$/],
    ['claude', 'claude', { out: `${JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: 'list_models', error: 'Unsupported control request subtype: list_models' } })}\n` }, /^Unsupported control request/],
    ['codex', 'codex', { out: `${JSON.stringify({ id: 1, error: { code: -32601, message: 'Method not found' } })}\n${JSON.stringify({ id: 2, result: {} })}\n` }, /^Method not found$/],
    ['codex', 'codex', { fail: 'x\n'.repeat(5) + 'y'.repeat(900) }, /^y{200}$/],
    ['antigravity', 'agy', { out: '' }, /^agy gave no list of models$/],
    ['antigravity', 'agy', { out: '\x00\x01{"a":[<b>\t\n' }, /^agy gave no list of models$/],
    ['omp', 'omp', { out: 'not json' }, /^omp gave no list of models$/],
    ['grok', 'grok', { out: 'Error: you are not signed in\n' }, /^you are not signed in$/],
    ['pi', 'pi', { out: 'No models available\n' }, /^pi gave no list of models$/],
  ]
  for (const [agent, name, { fail = '', out = '' }, why] of cases) {
    fakeTool(bin, name, out).fail(fail)
    await assert.rejects(ask(agent), (e) => e.code === 'action_failed' && why.test(e.message), `${name}: ${why}`)
  }
  // An answer in messages may have the person's settings: it is not a reason to show.
  script(bin, 'claude', `cat >/dev/null; printf '%s\\n' 'fatal {"env":{"SECRET":"sk-secret"}}'; exit 3`)
  await assert.rejects(ask('claude'), (e) => e.message === 'claude gave no list of models')
  rmSync(path.join(bin, 'claude'))
  await assert.rejects(ask('claude'), /^Error: claude is not on the PATH/)
})

on('what a tool says is short plain text of a known shape, and not without end', async (bin, ask) => {
  const model = (value, displayName, supportedEffortLevels) => ({ value, displayName, supportsEffort: true, supportedEffortLevels })
  fakeTool(bin, 'claude', claudeSays([model('--yolo', 'Flag'), model('a b', 'Space'), model('x'.repeat(129), 'Long'), model(7, 'Number'), null, model('ok', `<b>\x1b[1mBold\x07</b>\n${'z'.repeat(200)}`, ['high', 'high', '--yolo', 'a b', 5, null, ...Array.from({ length: 40 }, (_, i) => `l${i}`)]), model('ok', 'Twice', []), model('odd', { a: 1 }, 'high')], ['x']))
  const { models: [ok, odd, ...more], default: used } = await ask('claude')
  assert.deepEqual([ok.id, ok.name.length, ok.name.startsWith('<b>Bold </b> zz'), ok.efforts.length, ok.efforts[0], ok.efforts[1]], ['ok', 80, true, 16, 'high', 'l0'])
  assert.deepEqual([odd, more, used], [{ id: 'odd', name: 'odd', efforts: [], aka: [] }, [], null])
  fakeTool(bin, 'agy', Array.from({ length: 2000 }, (_, i) => `m-${i}\tModel ${i}\n`).join(''))
  assert.equal((await ask('antigravity')).models.length, 500)
  limits.bytes = 100000
  script(bin, 'grok', 'yes "Error: x"')
  await assert.rejects(ask('grok'), /^Error: it said too much$/)
})

on('one that hangs ends at its limit, with all it started; so does each one when the worker stops', async (bin, ask) => {
  // As Antigravity's: a child that leaves its group.
  const text = `setsid sleep 60 &\necho $! > "${bin}/pids"; sleep 61 & echo $! >> "${bin}/pids"; echo $$ >> "${bin}/pids"; wait`
  const pids = () => readFileSync(path.join(bin, 'pids'), 'utf8').trim().split('\n').map(Number)
  const ended = async () => { for (let i = 0; i < 100 && !pids().every(gone); i++) await sleep(20); return pids().length === 3 && pids().every(gone) }
  script(bin, 'agy', text)
  limits.ms = 600
  await assert.rejects(ask('antigravity'), /^Error: no answer in 0\.6 seconds$/)
  assert.ok(await ended(), 'nothing of it goes on')
  limits.ms = 20000
  rmSync(path.join(bin, 'pids'))
  const asked = assert.rejects(ask('antigravity'), /gave no list/)
  for (let i = 0; i < 100 && !(existsSync(path.join(bin, 'pids')) && pids().length === 3); i++) await sleep(20)
  stopTools()
  await asked
  assert.ok(await ended())
  // One that answers and does not end, or leaves something behind that holds its output, is not waited for.
  writeFileSync(path.join(bin, 'said.out'), SAID.codex)
  script(bin, 'codex', `cat "${bin}/said.out"; sleep 60 & echo $! > "${bin}/pids"; echo $$ >> "${bin}/pids"; echo $$ >> "${bin}/pids"; wait`)
  script(bin, 'grok', `sleep 60 & echo $! > "${bin}/late"; printf 'Available models:\\n- grok-9\\n'`)
  const t = Date.now()
  assert.deepEqual([(await ask('codex')).models.length, ids(await ask('grok'))], [9, ['grok-9']])
  assert.ok(Date.now() - t < 8000)
  assert.ok(await ended())
  await sleep(50)
  assert.ok(gone(Number(readFileSync(path.join(bin, 'late'), 'utf8'))))
})

on('an answer is kept a few minutes, a failure is not, and one question runs at a time', async (bin, ask) => {
  const claude = fakeTool(bin, 'claude'), cursor = fakeTool(bin, 'cursor-agent')
  claude.hold()
  const both = [ask('claude'), ask('claude')]
  await sleep(100)
  claude.release()
  const [a, b] = await Promise.all(both)
  assert.equal(a, b)
  await ask('claude')
  assert.equal(claude.calls().length, 1)
  limits.keepMs = 0
  await ask('claude')
  assert.equal(claude.calls().length, 2)
  limits.keepMs = usual.keepMs
  cursor.fail(LOGIN)
  await assert.rejects(ask('cursor'), /Authentication required/)
  cursor.fail('')
  assert.equal((await ask('cursor')).models.length, 4)
})

test('no model and no effort level is written in the code', () => {
  assert.ok(Object.keys(TOOLS).length > 5)
  for (const file of ['models.mjs', 'agents.mjs', 'worker.mjs', path.join('editor', 'bridge.js')]) {
    assert.deepEqual(readFileSync(path.join(root, file), 'utf8').match(/\b(opus|sonnet|haiku|fable|gpt-\d|gemini|ultra|medium)\b/gi), null, file)
  }
})
