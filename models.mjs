// The models an agent can use and the efforts of each, for the "Start agent…" dialog. Orca gives plugins no such list, so
// each agent's own tool is asked, as Orca does for its menus. This file knows how to ask and how to read the answer, never
// a model or a level. No question carries a prompt. The answer is untrusted: only short text of a known shape goes on.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { promises as fs, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { onPath } from './approvals.mjs'

/** What Orca's CLI is given: nothing that could be read as another flag. */
export const MODEL_RE = /^[A-Za-z0-9][\w.:/@+[\]-]{0,127}$/
export const EFFORT_RE = /^[A-Za-z][\w-]{0,31}$/
/** For each question: how long it takes at most, and how much it says. An answer is kept `keepMs`. */
export const limits = { ms: 15000, bytes: 4 << 20, keepMs: 5 * 60000 }
const MAX_MODELS = 500, MAX_EFFORTS = 16, MAX_AKA = 4
const WIN = process.platform === 'win32'
const fail = (message) => Object.assign(new Error(message), { code: 'action_failed' })

const lines = (out) => out.split(/\r?\n/)
const messages = (out) => lines(out).flatMap((l) => { try { const m = JSON.parse(l); return m && typeof m === 'object' ? [m] : [] } catch { return [] } })
const rows = (x) => (Array.isArray(x) ? x.filter((r) => r && typeof r === 'object') : [])
const claudeSaid = (out, id) => messages(out).find((m) => m.type === 'control_response' && m.response?.request_id === id)?.response
const codexSaid = (out, id) => messages(out).find((m) => m.id === id && !m.method)

/** The agents Orca 1.4.279 can start on a chosen model in a new workspace (no command says which; OpenCode takes one only
 *  in a workspace that exists), and how each one's tool is asked: `bin` with `args`; `send`, the lines it gets; `done`,
 *  for one that would go on after its answer. `read` gives { models: [{ id, name, efforts, aka }], default }: `aka` is
 *  another name the tool takes for the same model, and `default` the model it uses when none is chosen, as its
 *  configuration has it: not the one it recommends. Without `bin`, there is no way to ask. */
export const TOOLS = {
  __proto__: null,
  claude: {
    bin: 'claude',
    args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--no-session-persistence', '--settings', '{"disableAllHooks":true}'],
    env: { DISABLE_AUTOUPDATER: '1' },
    send: ['list_models', 'get_settings'].map((subtype) => ({ type: 'control_request', request_id: subtype, request: { subtype } })),
    read(out) {
      const said = claudeSaid(out, 'list_models')
      if (said?.subtype === 'error') throw fail(String(said.error))
      const list = rows(said?.response?.models).filter((r) => r.value !== 'default' && r.disabled !== true)
      const used = claudeSaid(out, 'get_settings')?.response?.applied?.model
      // The exact version its row names, not the short name that today means it: Orca knows the efforts of the first.
      return { models: list.map((r) => ({ id: isModel(r.resolvedModel) ? r.resolvedModel : r.value, aka: r.value, name: r.displayName, efforts: r.supportsEffort === true ? r.supportedEffortLevels : [] })), default: list.find((r) => r.resolvedModel === used)?.displayName ?? used }
    },
  },
  codex: {
    bin: 'codex',
    // Without its plugins: it would fetch them, and leave half a copy when it ends before that does.
    args: ['app-server', '-c', 'features.plugins=false'],
    send: [{ id: 0, method: 'initialize', params: { clientInfo: { name: 'kanvas-for-orca', title: 'Kanvas for Orca', version: '1' } } }, { method: 'initialized' },
      { id: 1, method: 'model/list', params: { limit: MAX_MODELS } }, { id: 2, method: 'config/read', params: {} }],
    done: (out) => !!codexSaid(out, 1) && !!codexSaid(out, 2),
    read(out) {
      const said = codexSaid(out, 1), config = codexSaid(out, 2)?.result?.config
      if (said?.error) throw fail(String(said.error.message))
      const list = rows(said?.result?.data).filter((r) => r.hidden !== true)
      const used = config && list.find((r) => (config.model ? r.id === config.model : r.isDefault === true))
      return { models: list.map((r) => ({ id: r.id, name: r.displayName, efforts: rows(r.supportedReasoningEfforts).map((e) => e.reasoningEffort) })), default: used?.displayName ?? config?.model }
    },
  },
  // Its efforts are part of the model's id. `id<TAB>name`.
  antigravity: { bin: 'agy', args: ['--log-file', os.devNull, 'models'], read: (out) => ({ models: lines(out).map((l) => l.split('\t')).filter((x) => x.length === 2).map(([id, name]) => ({ id: id.trim(), name })) }) },
  // The rest are as Orca reads them, not tried with the real tools. `id - Name (current, default)`:
  cursor: { bin: 'cursor-agent', args: ['--list-models'], read: (out) => ({ models: lines(out).flatMap((l) => { const m = /^(\S+)(?:\s+-\s+(.+?))?(?:\s+\((?:current|default)[^)]*\))?$/i.exec(l.trim()); return m ? [{ id: m[1], name: m[2] }] : [] }) }) },
  // Under "Available models:", `* id (default)` or `- id`, up to a blank line.
  grok: { bin: 'grok', args: ['models'], read: (out) => ({ models: (lines(out).join('\n').split(/^\s*Available models:.*$/m)[1] ?? '').trim().split(/\n\s*\n/)[0].split('\n').flatMap((l) => { const m = /^\s*[*-]\s+([^\s(]+)/.exec(l); return m ? [{ id: m[1] }] : [] }) }) },
  // A table: provider, model, context, max-out, thinking, images. It takes `provider/model`.
  pi: { bin: 'pi', args: ['--list-models'], read: (out) => ({ models: lines(out).map((l) => l.trim().split(/\s+/)).filter((x) => x.length >= 6 && x[0] !== 'provider').map(([provider, model]) => ({ id: `${provider}/${model}` })) }) },
  // A notice may come before its JSON.
  omp: { bin: 'omp', args: ['models', '--json'], read: (out) => ({ models: rows(JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)).models).map((r) => ({ id: r.selector || `${r.provider}/${r.id}`, name: r.name })) }) },
  muse: {},
  codebuddy: {},
}

const isModel = (x) => typeof x === 'string' && MODEL_RE.test(x)

/** One short line of plain text, or ''. */
const text = (x, max) => (typeof x === 'string' ? stripVTControlCharacters(x).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, max) : '')

/** What a tool's answer has that can be shown and launched, each model once. */
function tidy(said) {
  const models = new Map()
  for (const { id, name, efforts, aka } of rows(said?.models)) {
    if (!isModel(id)) continue
    const had = models.get(id), other = isModel(aka) && aka !== id ? [aka] : []
    if (had) { had.aka = [...new Set([...had.aka, ...other])].slice(0, MAX_AKA); continue }
    if (models.size === MAX_MODELS) continue
    const levels = (Array.isArray(efforts) ? efforts : []).filter((e) => typeof e === 'string' && EFFORT_RE.test(e))
    models.set(id, { id, name: text(name, 80) || id, efforts: [...new Set(levels)].slice(0, MAX_EFFORTS), aka: other })
  }
  return { models: [...models.values()], default: text(said?.default, 80) || null }
}

/** Why a tool gave no list, in its own words: the line that names an error, else the last one if it ended badly. */
function reason(out, err, bad) {
  const all = lines(`${out}\n${err}`).map((l) => text(l, 300)).filter(Boolean), named = all.find((l) => /^(\w*error|fatal)\b/i.test(l))
  return (named ?? (bad ? all.at(-1) : ''))?.replace(/^error:\s*/i, '').slice(0, 200)
}

/** Ends a tool and all it started: its process group, and while it is alive also what left the group. */
function killTree(child) {
  const alive = child.exitCode === null && child.signalCode === null
  if (WIN) return void (alive && spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }))
  const tree = new Set(alive ? [child.pid] : [])
  try {
    const all = alive ? execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 5000 }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number)) : []
    for (const pid of tree) for (const [p, parent] of all) if (parent === pid) tree.add(p)
  } catch { /* its group, then */ }
  for (const pid of [-child.pid, ...tree]) { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }
}

/** The tools running now, each in its folder: both go with the worker. */
const running = new Map()
export function stopTools() {
  for (const [child, cwd] of running) { killTree(child); try { rmSync(cwd, { recursive: true, force: true }) } catch { /* its own */ } }
  running.clear()
}
process.on('exit', stopTools)

/** Runs a tool with no shell, in `cwd`, until it ends, has answered, or goes over a limit. */
function run(file, tool, cwd) {
  const env = { ...process.env, ...tool.env }
  delete env.ELECTRON_RUN_AS_NODE // Orca's, for this worker
  const child = spawn(file, tool.args, { cwd, env, detached: !WIN, windowsHide: true, stdio: [tool.send ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
  running.set(child, cwd)
  return new Promise((resolve, reject) => {
    let size = 0, answered = false, timer
    const said = { out: [], err: [] }, whole = (k) => Buffer.concat(said[k]).toString('utf8')
    const after = (ms, f) => { clearTimeout(timer); timer = setTimeout(f, ms) }
    const end = (why) => {
      clearTimeout(timer)
      killTree(child)
      running.delete(child)
      for (const stream of [child.stdout, child.stderr]) stream?.destroy()
      if (why) reject(fail(why))
      else resolve({ out: whole('out'), err: whole('err'), bad: !answered && child.exitCode !== 0 })
    }
    after(limits.ms, () => end(`no answer in ${limits.ms / 1000} seconds`))
    for (const k of ['out', 'err']) {
      child[`std${k}`]?.on('data', (d) => {
        size += d.length
        if (size > limits.bytes) return end('it said too much')
        said[k].push(d)
        if (k !== 'out' || answered || !tool.done?.(whole('out'))) return
        // It goes on until it is told no more.
        answered = true
        child.stdin.end()
        after(2000, () => end())
      })
    }
    child.on('error', (e) => end(e.message))
    child.on('exit', () => after(500, () => end())) // something it left behind can keep its output open
    child.on('close', () => end())
    if (tool.send) {
      child.stdin?.on('error', () => {}) // it ended before reading: its own words say why
      child.stdin?.write(tool.send.map((m) => `${JSON.stringify(m)}\n`).join(''))
      if (!tool.done) child.stdin?.end()
    }
  })
}

async function ask({ bin, ...tool }) {
  const file = await onPath([WIN ? `${bin}.exe` : bin])
  if (!file) throw fail(`${bin} is not on the PATH that Orca gives to plugins`)
  // An empty folder of its own: no project's settings, hooks or servers, and nothing to trust.
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'kanvas-models-'))
  try {
    const { out, err, bad } = await run(file, tool, cwd)
    let list = null, why = ''
    try { list = tidy(tool.read(stripVTControlCharacters(out))) } catch (e) { if (e.code === 'action_failed') why = text(e.message, 200) }
    if (!bad && list?.models.length) return list
    // What answers in messages may have the person's settings in them.
    throw fail(why || reason(tool.send ? '' : out, err, bad) || `${bin} gave no list of models`)
  } finally { await fs.rm(cwd, { recursive: true, force: true }).catch(() => {}) }
}

/** The models of an agent: { models: [{ id, name, efforts, aka }], default }, or why not. An answer is kept for a few minutes,
 *  a failure is not; whoever asks while a tool is being asked waits for that same answer. */
export function modelLists() {
  const kept = new Map(), asking = new Map()
  return async (agent) => {
    const tool = typeof agent === 'string' ? TOOLS[agent] : undefined
    if (!tool) throw fail('Orca cannot start it on a chosen model in a new workspace')
    if (!tool.bin) return { models: [], default: null }
    const had = kept.get(agent)
    if (had && Date.now() - had.at < limits.keepMs) return had.list
    if (!asking.has(agent)) asking.set(agent, ask(tool).then((list) => { kept.set(agent, { at: Date.now(), list }); return list }).finally(() => asking.delete(agent)))
    return asking.get(agent)
  }
}
