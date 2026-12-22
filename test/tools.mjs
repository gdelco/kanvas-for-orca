// Stand-ins for the agents' own tools, on PATH only in a test: the real ones never run. Each says what the real one said
// on 2026-12-22 (Claude Code 2.1.355, Codex 0.167.0, Antigravity 1.6.2, Cursor's without a login), cut down. For Cursor
// with a login, Grok, OMP and Pi, what Orca 1.4.279 reads from them.
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ALL = ['low', 'medium', 'high', 'xhigh', 'max']
const claude = [['opus', 'claude-opus-5-6', 'Opus 5.6'], ['fable', 'claude-fable-5-2', 'Fable 5.2'], ['sonnet', 'claude-sonnet-5-6', 'Sonnet 5.6'], ['haiku', 'claude-haiku-5-5', 'Haiku 5.5'],
  ['claude-opus-5-5', '', 'Opus 5.5'], ['claude-sonnet-5-5', '', 'Sonnet 5.5'], ['claude-fable-5-1', '', 'Fable 5.1'], ['claude-haiku-4-5-20251001', '', 'Haiku 4.5'], ['claude-sonnet-5', '', 'Sonnet 5'], ['claude-opus-5', '', 'Opus 5'],
  ['claude-fable-5', '', 'Fable 5'], ['claude-opus-4-8', '', 'Opus 4.8'], ['claude-opus-4-7', '', 'Opus 4.7'], ['claude-opus-4-6', '', 'Opus 4.6']]
  .map(([value, resolvedModel, displayName]) => ({ value, resolvedModel: resolvedModel || value, displayName, ...(value.includes('haiku-4') ? {} : { supportsEffort: true, supportedEffortLevels: value.includes('4-6') ? ALL.filter((x) => x !== 'xhigh') : ALL }) }))
const codex = [['gpt-6.1-sol', 'GPT-6.1-Sol', 6], ['gpt-6-astra', 'GPT-6-Astra', 6], ['gpt-6-sol', 'GPT-6-Sol', 6], ['gpt-6-luna', 'GPT-6-Luna', 5], ['gpt-5.6-sol', 'GPT-5.6-Sol', 6], ['gpt-6.1-terra', 'GPT-6.1 Terra', 6], ['gpt-5.6-terra', 'GPT-5.6-Terra', 6], ['gpt-5.6-luna', 'GPT-5.6-Luna', 5], ['gpt-5.5', 'GPT-5.5', 4]]
  .map(([id, displayName, n]) => ({ id, model: id, displayName, hidden: false, supportedReasoningEfforts: [...ALL, 'ultra'].slice(0, n).map((reasoningEffort) => ({ reasoningEffort, description: 'Fast responses with lighter reasoning' })), isDefault: id === 'gpt-6.1-sol' }))
const json = (...all) => all.map((x) => `${JSON.stringify(x)}\n`).join('')
export const claudeSays = (models, model = 'claude-fable-5-2') => json(
  { type: 'control_response', response: { subtype: 'success', request_id: 'list_models', response: { models: [{ value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)', supportsEffort: true, supportedEffortLevels: ALL }, ...models] } } },
  { type: 'control_response', response: { subtype: 'success', request_id: 'get_settings', response: { effective: { env: { SECRET: 'sk-secret' } }, applied: { model } } } })
export const codexSays = (data, model = 'gpt-6-astra') => json({ id: 0, result: { userAgent: 'x' } }, { method: 'remoteControl/status/changed', params: { status: 'disabled' } }, { id: 2, result: { config: { model } } }, { id: 1, result: { data, nextCursor: null } })
export const LOGIN = "Error: Authentication required. Run 'agent login', pass --api-key/--auth-token, or set CURSOR_API_KEY/CURSOR_AUTH_TOKEN.\n"
export const SAID = {
  claude: claudeSays(claude), codex: codexSays(codex),
  agy: 'gemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-low\tGemini Neon (Low)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n',
  'cursor-agent': 'Available models\n\nauto - Auto (current, default)\nsonnet-5.6 - Sonnet 5.6\nsonnet-5.6-thinking - Sonnet 5.6 (Thinking)\nplain-id\n\nTip: use --model <id> to switch.\n',
  grok: 'Default model: grok-9\n\nAvailable models:\n  * grok-9 (default)\n  - grok-9-fast\n\n  - not this\n',
  omp: 'A new version is available\n' + JSON.stringify({ models: [{ provider: 'openai', id: 'gpt-6-sol', selector: 'openai/gpt-6-sol', name: 'GPT-6-Sol' }, { provider: 'local', id: 'tiny' }] }),
  pi: 'provider   model      context  max-out  thinking  images\nanthropic  opus-5.6   200K     64K      yes       yes\nopenai     gpt-6-sol  400K     128K     yes       no\n',
}

/** Puts a stand-in in `bin`, which says `out`. While the file <bin>/<name>.hold exists it waits before anything else;
 *  <bin>/<name>.fail is its error, with exit 1. */
export function fakeTool(bin, name, out = SAID[name]) {
  const at = (x) => path.join(bin, `${name}.${x}`)
  writeFileSync(at('out'), out)
  // Codex goes on until its input ends; the others read all of theirs first.
  const talk = name === 'codex' ? [`cat "${at('out')}"`, `cat > "${at('in')}"`] : [`cat > "${at('in')}"`, `cat "${at('out')}"`]
  script(bin, name, `echo "$*" >> "${at('calls')}"; pwd > "${at('cwd')}"; env > "${at('env')}"
while [ -f "${at('hold')}" ]; do sleep 0.05; done
if [ -f "${at('fail')}" ]; then cat "${at('fail')}" >&2; exit 1; fi
${talk.join('\n')}`)
  return {
    calls: () => (existsSync(at('calls')) ? readFileSync(at('calls'), 'utf8').trim().split('\n') : []),
    saw: (x) => readFileSync(at(x), 'utf8'),
    hold: () => writeFileSync(at('hold'), ''), release: () => rmSync(at('hold'), { force: true }),
    fail: (why) => (why ? writeFileSync(at('fail'), why) : rmSync(at('fail'), { force: true })),
    says: (text) => writeFileSync(at('out'), text),
  }
}
export function script(bin, name, text) {
  writeFileSync(path.join(bin, name), `#!/bin/sh\n${text}\n`)
  chmodSync(path.join(bin, name), 0o755)
}
