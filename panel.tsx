// Kanvas for Orca, the sidebar panel: the Kanvas boards in Orca, "New board" (also the way to make the first one,
// before any board or launcher exists), who works on each board, and whether agent approvals are on. No build step: Orca
// compiles it.
import {
  atom, Badge, Button, Code, EmptyState, Field, Heading, IconButton, Input, List, ListItem, plugin, RadioGroup, read, Row,
  Select, Separator, set, Stack, Text, type PanelContext,
} from 'orca'

type Board = { name: string; title: string; detail: string }
type Dest = { workspace: string; label: string; path: string; existing: string | null }
type Approvals = { state: 'off' | 'on' | 'paused' | 'invalid'; config: string; error: string | null; boards: string[]; receiver: string }
/** Who works on a board, and how that goes (auto.mjs). */
type Settings = { who: 'nobody' | 'bot' | 'agent'; paused: boolean; bot: { id: string; name: string } | null; chat: string | null; project: string | null; agent: string | null; model: string; effort: string; limit: number }
type Crew = { board: string; title: string; detail: string; automation: boolean; settings: Settings; hold: string | null; cards: { id: string; state: string; agent: string | null; why: string | null }[] }
type Choices = { projects: { id: string; name: string }[]; project: string | null; agents: { id: string; name: string }[]; agent: string | null; why: string | null; models: Record<string, unknown> }
type Bots = { bots: { id: string; name: string; paused: boolean }[]; chats: { id: string; title: string }[]; automation: { id: string; name: string } | null; of: string }
type Models = { models: { id: string; name: string; efforts: string[]; aka: string[] }[]; default: string | null; error?: string }

const boards = atom<Board[] | null>(null)
const dests = atom<Dest[]>([])
const status = atom<Approvals | null>(null)
const title = atom('')
const dest = atom('')
const busy = atom(false)
const problem = atom<string | null>(null)
const crews = atom<Crew[]>([])
const crewBoard = atom('')
const choices = atom<{ board: string; is: Choices } | null>(null)
const models = atom<Record<string, Models>>({})
const other = atom<string | null>(null) // a model being written by hand
const bots = atom<Bots | null>(null)
const picking = atom(false) // "A bot" is chosen, and not yet which one
const crewProblem = atom<string | null>(null)

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

async function refresh(): Promise<void> {
  try {
    const [list, free, approvals] = await Promise.all([
      plugin.request('boards.list', {}) as Promise<{ boards: Board[] }>,
      plugin.request('board.destinations', {}) as Promise<Dest[]>,
      plugin.request('approvals.status', {}) as Promise<Approvals>,
    ])
    set(boards, list.boards)
    set(dests, free)
    set(status, approvals)
    if (!free.some((d) => d.workspace === read(dest))) set(dest, free[0]?.workspace ?? '')
    set(problem, null)
    await crew()
  } catch (e) {
    set(problem, message(e))
  }
}

async function open(name: string): Promise<void> {
  try { await plugin.request('board.open', { target: name }) } catch (e) { set(problem, message(e)) }
}

async function create(): Promise<void> {
  set(busy, true)
  try {
    await plugin.request('board.create', { title: read(title), dest: read(dest) })
    set(title, '')
    await refresh()
  } catch (e) {
    await refresh() // the board may exist even when opening its tab failed
    set(problem, message(e))
  } finally {
    set(busy, false)
  }
}

export function setup(ctx: PanelContext): void {
  void refresh()
  ctx.subscriptions.push(plugin.on('agents', () => { void crew() }))
}

const chosenCrew = () => read(crews).find((c) => c.board === read(crewBoard)) ?? read(crews)[0]

async function crew(): Promise<void> {
  try {
    set(crews, (await plugin.request('auto.boards', {})) as unknown as Crew[])
    const s = chosenCrew()?.settings
    if (s?.who === 'agent') await choose()
    if (s?.who === 'bot' || chosenCrew()?.automation) await listBots(s?.who === 'bot' ? s.bot?.id ?? null : null)
  } catch (e) { set(crewProblem, message(e)) }
}

/** The person's bots, with the chats of the one chosen. Asked to Orca again only for another one, or to `again`. */
async function listBots(bot: string | null, again = false): Promise<void> {
  const c = chosenCrew(), of = `${c?.board} ${bot}`
  if (!c || (!again && read(bots)?.of === of)) return
  set(bots, { ...((await plugin.request('auto.bots', { bot, board: c.board })) as unknown as Omit<Bots, 'of'>), of })
}

/** The answer to "Who works on this board". A bot is not chosen until the person says which. */
async function pickWho(who: Settings['who']): Promise<void> {
  set(picking, who === 'bot' && !chosenCrew()?.settings.bot)
  if (!read(picking)) return change({ who })
  try { await listBots(null, true); set(crewProblem, null) } catch (e) { set(crewProblem, message(e)) }
}

/** What an agent for each card can be: the projects, the agents, and the models of the one chosen. */
async function choose(): Promise<Choices | null> {
  const c = chosenCrew()
  if (!c) return null
  if (read(choices)?.board !== c.board) set(choices, { board: c.board, is: (await plugin.request('auto.choices', { board: c.board })) as unknown as Choices })
  const { is } = read(choices)!, agent = c.settings.agent ?? is.agent
  if (agent && is.models[agent] && !read(models)[agent]) {
    void plugin.request('agent.models', { agent }).then((m) => m as unknown as Models, (e) => ({ models: [], default: null, error: message(e) }))
      .then((m) => set(models, { ...read(models), [agent]: m }))
  }
  return is
}

async function change(settings: Partial<Settings>): Promise<void> {
  const c = chosenCrew()
  if (!c) return
  try {
    if (settings.who === 'agent' && !c.settings.agent) {
      const is = await choose()
      if (!is?.agent) throw new Error(is?.why ?? 'Orca found no agent on this computer')
      settings = { ...settings, agent: is.agent, project: is.project }
    }
    await plugin.request('auto.set', { board: c.board, ...settings })
    set(picking, false)
    set(crewProblem, null)
    set(other, null)
  } catch (e) { set(crewProblem, message(e)) }
  await crew()
}

/** The value of the option that chooses nothing: Orca takes no empty one, and no project, model or effort is called this. */
const NONE = '-'
const some = (v: string) => (v === NONE ? '' : v)
const WORDS: Record<string, string> = { queued: 'Queued', unsent: 'Not sent', sent: 'Sent', received: 'Received', starting: 'Starting', working: 'Working', waiting: 'Waiting for you', blocked: 'Waiting for you', open: 'Open', unknown: 'Unknown', stopped: 'Not started', failed: 'Not started', lost: 'Not started' }

function AgentPerCard({ settings: s }: { settings: Settings }) {
  const is = read(choices)?.is, agent = s.agent ?? ''
  if (!is) return null
  const known = read(models)[agent], all = known?.models ?? [], model = all.find((m) => m.id === s.model || m.aka.includes(s.model))
  const efforts = [...new Set([...(model?.efforts ?? []), ...(s.effort ? [s.effort] : [])])]
  const named = (list: { id: string; name: string }[], id: string) => (!id || list.some((x) => x.id === id) ? list : [...list, { id, name: id }]).map((x) => ({ value: x.id, label: x.name }))
  const written = read(other)
  return (
    <Stack gap="sm">
      <Select label="Project" value={s.project ?? NONE} options={[{ value: NONE, label: "Only the card's Repo: line" }, ...is.projects.map((p) => ({ value: p.id, label: p.name })), ...(s.project && !is.projects.some((p) => p.id === s.project) ? [{ value: s.project, label: 'A project that is gone' }] : [])]} onChange={(v) => change({ project: some(v) || null })} />
      <Select label="Agent" value={agent || undefined} options={named(is.agents, agent)} onChange={(v) => change({ agent: v, model: '', effort: '' })} />
      {is.why ? <Text tone="warning" size="xs">{is.why}</Text> : null}
      {is.models[agent] ? (
        <Select label="Model" value={written === null ? model?.id ?? (s.model || NONE) : 'other…'} options={[{ value: NONE, label: known?.default ? `Default (${known.default})` : 'Default' }, ...named(all, model?.id ?? s.model), { value: 'other…', label: 'Other…' }]}
          onChange={(v) => (v === 'other…' ? set(other, '') : change({ model: some(v), effort: '' }))} />
      ) : null}
      {written === null ? null : (
        <Row gap="xs" align="end">
          <Input label="Model name or id" value={written} maxLength={128} onChange={(v) => set(other, v)} onSubmit={(v) => change({ model: v.trim(), effort: '' })} />
          <Button size="sm" disabled={!written.trim()} onPress={() => change({ model: written.trim(), effort: '' })}>Use</Button>
        </Row>
      )}
      {known?.error ? <Text muted size="xs">{`No list of models: ${known.error}`}</Text> : null}
      {s.model && efforts.length ? <Select label="Effort" value={s.effort || NONE} options={[{ value: NONE, label: 'Default' }, ...efforts.map((e) => ({ value: e, label: e }))]} onChange={(v) => change({ effort: some(v) })} /> : null}
      <Select label="Agents at once" value={String(s.limit)} options={Array.from({ length: 10 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))} onChange={(v) => change({ limit: Number(v) })} />
    </Stack>
  )
}

function BotOfBoard({ settings: s }: { settings: Settings }) {
  const is = read(bots), bot = s.who === 'bot' ? s.bot : null
  if (!is) return null
  if (!is.bots.length && !bot) return <Text muted size="xs">You have no bots in Orca yet. Make one there, then press Refresh.</Text>
  const gone = bot && !is.bots.some((b) => b.id === bot.id)
  return (
    <Stack gap="sm">
      <Select label="Bot" value={bot?.id} placeholder="Choose a bot" options={[...is.bots.map((b) => ({ value: b.id, label: b.paused ? `${b.name} (paused)` : b.name })), ...(gone ? [{ value: bot.id, label: `${bot.name} (no longer in Orca)` }] : [])]}
        onChange={(v) => { const b = is.bots.find((x) => x.id === v); if (b) return change({ who: 'bot', bot: { id: b.id, name: b.name } }) }} />
      {bot ? <Select label="Chat" value={s.chat ?? NONE} options={[{ value: NONE, label: 'A new one for this board' }, ...is.chats.map((c) => ({ value: c.id, label: c.title })), ...(s.chat && !is.chats.some((c) => c.id === s.chat) ? [{ value: s.chat, label: "This board's chat" }] : [])]} onChange={(v) => change({ chat: some(v) || null })} /> : null}
    </Stack>
  )
}

/** A board that approvals.json gives to an automation, which only knows approvals: a bot can hear of the rest. */
function WithAutomation({ settings: s }: { settings: Settings }) {
  const bot = read(bots)?.automation
  return (
    <Stack gap="sm">
      <Text muted size="xs">{`Approving here starts the Orca automation${bot ? ` of ${bot.name}` : ''} that approvals.json names for this board. To choose somebody here instead, take the board out of that file.`}</Text>
      {s.who === 'bot' || read(picking) ? null : (
        <Stack gap="xs">
          <Text muted size="xs">{`That automation does not hear of your replies, cards you send back or notes. ${bot ? bot.name : 'One of your bots'} can get them as messages, in one chat of this board. The automation, its prompt and approvals.json stay as they are.`}</Text>
          <Row><Button size="sm" variant="outline" onPress={() => (bot ? change({ who: 'bot', bot }) : pickWho('bot'))}>{bot ? `Tell ${bot.name} those too` : 'Tell a bot those too'}</Button></Row>
        </Stack>
      )}
    </Stack>
  )
}

function WhoWorks() {
  const all = read(crews), c = chosenCrew()
  if (!c) return null
  const s = c.settings
  return (
    <Stack gap="sm">
      <Text weight="medium">Who works on this board</Text>
      {all.length > 1 ? <Select label="Board" value={c.board} options={all.map((x) => ({ value: x.board, label: `${x.title} · ${x.detail}` }))} onChange={(v) => { set(crewBoard, v); set(other, null); set(picking, false); void crew() }} /> : null}
      {read(crewProblem) ? <Text tone="danger" size="sm">{read(crewProblem)}</Text> : null}
      {c.automation ? <WithAutomation settings={s} /> : (
        <RadioGroup label="Who works on this board" labelHidden value={read(picking) ? 'bot' : s.who} onChange={(v) => pickWho(v as Settings['who'])} options={[
          { value: 'nobody', label: 'Nobody', description: 'Approving only approves. Start agent… is always there.' },
          { value: 'bot', label: 'A bot', description: 'One of your Orca bots is told what you approve, reply, send back or write here. It decides, and starts its own agents.' },
          { value: 'agent', label: 'An agent for each card', description: 'It starts when you approve the card here, and the cards it waits for are done. It goes on when you reply to it or send the card back.' },
        ]} />
      )}
      {read(picking) ? <BotOfBoard settings={s} /> : null}
      {s.who === 'nobody' || read(picking) ? null : (
        <Stack gap="sm">
          {s.who === 'bot' ? <BotOfBoard settings={s} /> : <AgentPerCard settings={s} />}
          {c.hold ? <Text tone="warning" size="xs">{`${s.who === 'bot' ? 'Nothing is sent' : 'Nothing starts'} now: ${c.hold}.`}</Text> : null}
          <Row gap="xs">
            <Button size="sm" variant="outline" onPress={() => change({ paused: !s.paused })}>{s.paused ? 'Resume' : 'Pause'}</Button>
            {c.automation ? <Button size="sm" variant="ghost" onPress={() => change({ who: 'nobody' })}>Stop telling</Button> : null}
          </Row>
          <Text muted size="xs">{s.who === 'bot'
            ? `Only what you do in the editor counts, from now on. If you pause, it waits here. If you choose somebody else, what ${s.bot?.name} already has goes on, and what waits is not sent; with another bot, what waits goes to that one.`
            : 'Only what you do in the editor counts, from now on. If you pause, agents already working go on and the rest waits here. If you choose somebody else, agents already working go on too, and the cards that wait stay in To do with nobody.'}</Text>
        </Stack>
      )}
      {c.cards.length ? <List label="Agents on this board">{c.cards.map((x) => <ListItem key={x.id} title={`${x.id} · ${WORDS[x.state] ?? x.state}`} description={[x.agent, x.why].filter(Boolean).join(x.state === 'sent' || x.state === 'received' ? ' ' : ': ')} />)}</List> : null}
    </Stack>
  )
}

function NewBoard() {
  const free = read(dests)
  const chosen = free.find((d) => d.workspace === read(dest))
  if (!free.length) {
    return <Text muted size="sm">Every folder and project in Orca already has a board. Add a folder to Orca to make another one.</Text>
  }
  const ready = !!chosen && (!!chosen.existing || read(title).trim().length > 0)
  return (
    <Stack gap="sm">
      <Select label="Folder" value={read(dest)} options={free.map((d) => ({ value: d.workspace, label: `${d.label} · ${d.path}` }))} onChange={(v) => set(dest, v)} />
      {chosen?.existing ? null : (
        <Input label="Board name" value={read(title)} placeholder="For example: Website relaunch" maxLength={80} onChange={(v) => set(title, v)} onSubmit={() => (ready ? create() : undefined)} />
      )}
      <Text muted size="xs">
        {chosen?.existing
          ? `${chosen.path} already has the board "${chosen.existing}". Kanvas adds only kanvas.kanvas there to open it; kanvas.json is not changed.`
          : `Creates kanvas.json and kanvas.kanvas in ${chosen?.path ?? 'the folder'}. No file is overwritten.`}
      </Text>
      <Button icon="add" disabled={!ready || read(busy)} onPress={create}>{chosen?.existing ? 'Open this board' : 'Create board'}</Button>
    </Stack>
  )
}

function AgentApprovals() {
  const s = read(status)
  if (!s) return null
  const tone = s.state === 'on' ? 'success' : s.state === 'invalid' ? 'warning' : 'neutral'
  return (
    <Stack gap="xs">
      <Row justify="between">
        <Text weight="medium">Agent approvals</Text>
        <Badge tone={tone}>{s.state}</Badge>
      </Row>
      {s.state === 'invalid' ? <Text tone="warning" size="xs">{s.error}</Text> : null}
      <Text muted size="xs">
        {s.state === 'on'
          ? `On for ${s.boards.length} board${s.boards.length === 1 ? '' : 's'}: an Approve there starts the Orca automation you chose.`
          : 'Off: approving a card changes the board only. To let an Approve start an agent of yours, write the local config below (see docs/agents.md).'}
      </Text>
      <Code block>{s.config}</Code>
      <Text muted size="xs">Your agent reads approvals with:</Text>
      <Code block>{`node "${s.receiver}" pending --board <path/to/kanvas.json>`}</Code>
    </Stack>
  )
}

export default function Panel() {
  const list = read(boards)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Kanvas boards</Heading>
        <IconButton icon="refresh" label="Refresh" variant="ghost" onPress={() => { set(bots, null); return refresh() }} />
      </Row>
      {read(problem) ? <Text tone="danger" size="sm">{read(problem)}</Text> : null}
      {list === null ? null : list.length ? (
        <List label="Kanvas boards">
          {list.map((b) => <ListItem key={b.name} title={b.title} description={b.detail} icon="layers" onPress={() => open(b.name)} />)}
        </List>
      ) : (
        <EmptyState title="No Kanvas board yet" description="Make the first one below. It opens in an editor tab with the Graph and Board views." icon="layers" />
      )}
      <Separator />
      <Field label="New board">
        <NewBoard />
      </Field>
      {read(crews).length ? <Separator /> : null}
      <WhoWorks />
      <Separator />
      <AgentApprovals />
    </Stack>
  )
}
