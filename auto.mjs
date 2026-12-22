// Who works on each board, as the person chose in the Kanvas panel: nobody (the default: approving only approves), or an
// agent for each card, which starts when they approve it. The settings live in the plugin's own storage on this
// computer, one key per board: nothing in a repository, a board or a card can turn them on, raise the limit, or choose the
// agent or its model. The approvals that wait are in the registry of approvals.mjs, and the launches in agents.mjs.
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { checkAgent } from './agents.mjs'
import { holdsPlace } from './approvals.mjs'

const KEY = 'auto/'
const keyOf = (board) => KEY + createHash('sha256').update(board).digest('hex').slice(0, 16)
const WHO = ['nobody', 'agent']
/** `project` null: only the cards with a `Repo:` line get an agent. */
const OFF = { who: 'nobody', paused: false, project: null, agent: null, model: '', effort: '', limit: 2 }
export const MAX_LIMIT = 10
const fail = (message) => Object.assign(new Error(message), { code: 'invalid_params' })

/** @param {any} orca @param {{ started: any, approved: () => any }} deps agents.mjs and approvals.mjs for this worker */
export function auto(orca, { started, approved }) {
  const changed = () => orca.panels.post('agents', {})
  const settings = async (board) => ({ ...OFF, ...(await orca.storage.get(keyOf(board)))?.settings })
  const save = (board, next) => orca.storage.set(keyOf(board), { board, settings: next })
  /** @type {Promise<unknown>} */
  let chain = Promise.resolve()

  const self = {
    settings,
    changed,
    state: started.state,
    launchedAt: started.launchedAt,
    start: (board, id, s) => started.startAuto(board, id, s),

    /** The boards where somebody works. */
    async boards() {
      const kept = await Promise.all((await orca.storage.keys()).filter((k) => k.startsWith(KEY)).map((k) => orca.storage.get(k)))
      return kept.filter((x) => x && x.settings.who !== 'nobody').map((x) => x.board)
    },

    /** Changes some settings of a board, one change at a time. With another `who`, no approval from before
     *  counts. */
    set(board, input) {
      const run = chain.then(async () => {
        const was = await settings(board), next = { ...was }
        for (const [key, value] of Object.entries(input ?? {})) {
          if (!Object.hasOwn(OFF, key)) throw fail(`Unknown setting: ${key}`)
          next[key] = value
        }
        if (!WHO.includes(next.who)) throw fail('Choose who works on this board')
        if (typeof next.paused !== 'boolean') throw fail('paused is true or false')
        if (!Number.isInteger(next.limit) || next.limit < 1 || next.limit > MAX_LIMIT) throw fail(`From 1 to ${MAX_LIMIT} agents can work at once`)
        if (next.project !== null && typeof next.project !== 'string') throw fail('Choose a project')
        if (next.who === 'agent' || next.agent !== null) checkAgent(next)
        if (next.who !== 'nobody' && (await approved().now(board)).automation) throw fail('This board has an automation in approvals.json. Take it out of there first')
        if (next.who !== was.who) await approved().drop(board)
        await save(board, next)
        if (next.who !== 'nobody') approved().wake(board)
        changed()
      })
      chain = run.catch(() => {})
      return run
    },

    /** The board has an automation now, which goes first. */
    async yield(board) {
      if ((await settings(board)).who !== 'nobody') await self.set(board, { who: 'nobody' })
    },

    /** Each card's agent, and the cards approved that have none yet: `queued`, or `stopped` when none will start, with
     *  `why`. With an agent for each card, also what the page says when a card is approved: `auto`. */
    async cards(file) {
      const board = await fs.realpath(file)
      const [cards, { settings: s, automation, hold, queue }] = await Promise.all([started.state(board), approved().now(board)])
      if (automation || s.who !== 'agent') return cards
      let free = s.limit - Object.values(cards).filter((c) => holdsPlace(c.state)).length
      for (const { id, unmet, error } of queue) {
        if (cards[id]?.live) continue
        const why = error ?? hold ?? (unmet ? `it waits for ${unmet.join(', ')}` : free-- > 0 ? 'in a few seconds' : `it waits for a place: ${s.limit} at once`)
        cards[id] = { state: error ? 'stopped' : 'queued', live: false, terminal: false, agent: s.agent, model: null, project: null, name: null, error: null, why }
      }
      return { ...cards, auto: { limit: s.limit, free: Math.max(0, free), hold } }
    },
  }
  return self
}
