// Who works on each board, as the person chose in the Kanvas panel or on the board itself: nobody (the default: approving
// only approves), one of their Orca bots, which gets a message with what they approve and starts its own agents, or an agent for each card, which
// starts when they approve it. The settings live in the plugin's own storage on this computer, one key per board: nothing
// in a repository, a board or a card can turn them on, raise the limit, or choose the bot, the agent or its model. The
// approvals that wait are in the registry of approvals.mjs, the launches in agents.mjs and the messages in bots.mjs.
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { checkAgent } from './agents.mjs'
import { holdsPlace } from './approvals.mjs'
import { botOf, isBot, isChat, listBots, sendToBot } from './bots.mjs'

const KEY = 'auto/'
const keyOf = (board) => KEY + createHash('sha256').update(board).digest('hex').slice(0, 16)
const WHO = ['nobody', 'bot', 'agent']
/** `bot`: { id, name }. `chat` null: the first message starts a chat of this board, and the next ones go there.
 *  `project` null: only the cards with a `Repo:` line get an agent. */
const OFF = { who: 'nobody', paused: false, bot: null, chat: null, project: null, agent: null, model: '', effort: '', limit: 2 }
export const MAX_LIMIT = 10
const fail = (message) => Object.assign(new Error(message), { code: 'invalid_params' })

/** @param {any} orca @param {{ started: any, approved: () => any }} deps agents.mjs and approvals.mjs for this worker */
export function auto(orca, { started, approved }) {
  const changed = () => orca.panels.post('agents', {})
  const settings = async (board) => ({ ...OFF, ...(await orca.storage.get(keyOf(board)))?.settings })
  /** `yielded`: it is nobody because of an automation, not because the person said so. */
  const save = (board, next, yielded = false) => orca.storage.set(keyOf(board), { board, settings: next, ...(yielded ? { yielded } : {}) })
  /** The person has said who works on this board, even if nobody. */
  const chosen = async (board) => { const kept = await orca.storage.get(keyOf(board)); return !!kept && !kept.yielded }
  /** @type {Promise<unknown>} */
  let chain = Promise.resolve()
  const names = new Map()
  /** One change of the settings at a time. */
  const serial = (fn) => { const run = chain.then(fn); chain = run.catch(() => {}); return run }

  const self = {
    settings,
    changed,
    state: started.state,
    reachedAt: started.reachedAt,
    goOn: (board, id, kinds) => started.goOn(board, id.toUpperCase(), kinds),
    start: (board, id, s) => started.startAuto(board, id, s),

    /** A message to the bot of this board: one chat for all of them, so that the bot remembers. */
    async send(board, m) {
      const chat = await sendToBot(board, m)
      await serial(async () => { const s = await settings(board); if (s.bot?.id === m.bot.id && s.chat === m.chat && chat !== m.chat) await save(board, { ...s, chat }) })
    },
    noChat: (board) => serial(async () => save(board, { ...(await settings(board)), chat: null })),

    /** The name of the bot of an automation. Asked to Orca once; meanwhile, and with none, "the automation". */
    botName(automation) {
      const none = 'the automation'
      if (automation && !names.has(automation)) {
        names.set(automation, none)
        botOf(automation).then((b) => { if (b) { names.set(automation, b.name); changed() } }, () => { setTimeout(() => names.delete(automation), 60000).unref?.() })
      }
      return names.get(automation) ?? none
    },

    /** The bots to choose from. One that has a new name in Orca has it here too. */
    async bots() {
      const bots = await listBots()
      for (const board of await self.boards()) await serial(async () => {
        const s = await settings(board), now = bots.find((b) => b.id === s.bot?.id)
        if (now && now.name !== s.bot.name) await save(board, { ...s, bot: { id: now.id, name: now.name } })
      })
      return bots
    },

    /** The boards where somebody works. */
    async boards() {
      const kept = await Promise.all((await orca.storage.keys()).filter((k) => k.startsWith(KEY)).map((k) => orca.storage.get(k)))
      return kept.filter((x) => x && x.settings.who !== 'nobody').map((x) => x.board)
    },

    /** Changes some settings of a board. With another `who`, no approval from before counts; with another bot, those that
     *  wait go to that one. */
    set(board, input, yielded = false) {
      return serial(async () => {
        const was = await settings(board), next = { ...was }
        for (const [key, value] of Object.entries(input ?? {})) {
          if (!Object.hasOwn(OFF, key)) throw fail(`Unknown setting: ${key}`)
          next[key] = value
        }
        if (next.who !== was.who && !Object.hasOwn(input, 'paused')) next.paused = false // that was for who worked here before
        if (!WHO.includes(next.who)) throw fail('Choose who works on this board')
        if (typeof next.paused !== 'boolean') throw fail('paused is true or false')
        if (!Number.isInteger(next.limit) || next.limit < 1 || next.limit > MAX_LIMIT) throw fail(`From 1 to ${MAX_LIMIT} agents can work at once`)
        if (next.project !== null && typeof next.project !== 'string') throw fail('Choose a project')
        if (next.bot !== null && !isBot(next.bot) || next.who === 'bot' && !next.bot) throw fail('Choose a bot')
        if (next.bot?.id !== was.bot?.id && !Object.hasOwn(input, 'chat')) next.chat = null
        if (!isChat(next.chat)) throw fail('Choose a chat')
        if (next.who === 'agent' || next.agent !== null) checkAgent(next)
        // A bot can hear of the rest there: approvals stay with the automation.
        if (next.who === 'agent' && (await approved().now(board)).automation) throw fail('This board has an automation in approvals.json. Take it out of there first')
        if (next.who !== was.who || next.bot?.id !== was.bot?.id) await approved().drop(board, next.who === was.who)
        await save(board, next, yielded)
        if (next.who !== 'nobody') approved().wake(board)
        changed()
      })
    },

    /** The board has an automation now, which starts agents on its approvals. */
    async yield(board) {
      if ((await settings(board)).who === 'agent') await self.set(board, { who: 'nobody' }, true)
    },

    /** Each card's agent, and the cards approved that have none yet: `queued`, or `stopped` when none will start, with
     *  `why`. `how` is what comes next for a card with an agent, after what the person wrote on it. And `auto`: who hears
     *  of what a person does here, for the page to say it; `automation` is the name of its bot, `chosen` false until the
     *  person says who. */
    async cards(file) {
      const board = await fs.realpath(file)
      const [cards, { settings: s, automation, hold, queue, told }, linked] = await Promise.all([started.state(board), approved().now(board), started.linked(board)])
      for (const c of Object.values(cards)) if (c.again) c.how = 'It is a new agent: the one before had ended'
      // Those that work for a bot, and before them, that the bot has the card. One started here is this card's own.
      for (const [id, c] of Object.entries(linked)) if (!cards[id]?.live) cards[id] = c
      for (const { id, at, claimed, bot } of told) {
        const c = cards[id], who = bot ?? await self.botName(automation), say = (what) => (claimed ? `has ${what}` : `was told ${what === 'this card' ? 'about ' : ''}${what} and has not taken it yet`)
        if (c?.live || (c?.linked && (holdsPlace(c) || c.at > at))) { if (bot && !c.how && c.at < at) c.how = `${who} ${say('what you did here')}`; continue }
        cards[id] = { state: claimed ? 'received' : 'sent', live: false, terminal: false, agent: who, bot: true, model: null, project: null, name: null, error: null, why: say('this card') }
      }
      for (const c of Object.values(cards)) delete c.at
      const crew = { who: s.who, chosen: await chosen(board), paused: s.paused, automation: automation && self.botName(automation), bot: s.who === 'bot' ? s.bot.name : null, hold }
      if (s.who === 'nobody') return { ...cards, auto: crew }
      const bot = s.who === 'bot' ? s.bot.name : null
      let free = bot ? Infinity : s.limit - Object.values(cards).filter(holdsPlace).length
      for (const { id, kind, unmet, error, ended, told } of queue) {
        const c = cards[id]
        if (kind && !bot) {
          if (c) c.how = ended ? `It was not told what you wrote: ${error}` : told ? `It was told what you wrote${c.late ? '. Orca keeps the message until it can read it' : ''}` : hold ? `It is not told what you wrote yet: ${hold}`
            : holdsPlace(c) ? 'It goes on with what you wrote when its turn ends' : free-- > 0 ? 'It goes on with what you wrote in a few seconds' : `It goes on with what you wrote when there is a place: ${s.limit} at once`
          continue
        }
        if (c?.live && !kind) continue
        const why = (ended && error) || hold || (unmet ? `it waits for ${unmet.join(', ')}` : error || (free-- > 0 ? 'in a few seconds' : `it waits for a place: ${s.limit} at once`))
        if (c?.live || (c?.linked && holdsPlace(c))) { c.how = `${bot} is ${error ? 'not ' : ''}told what you wrote: ${why}`; continue }
        cards[id] = { state: ended ? 'stopped' : error ? 'unsent' : 'queued', live: false, terminal: false, agent: bot ?? s.agent, bot: !!bot, model: null, project: null, name: null, error: null, why }
      }
      return { ...cards, auto: { ...crew, ...(bot ? {} : { limit: s.limit, free: Math.max(0, free) }) } }
    },
  }
  return self
}
