// Kanvas for Orca, the sidebar panel: the Kanvas boards in Orca, "New board" (also the way to make the first one,
// before any board or launcher exists), who hears of each board, and whether agent approvals are on. No build step: Orca
// compiles it.
import {
  atom, Badge, Button, Code, EmptyState, Field, Heading, IconButton, Input, List, ListItem, plugin, read, Row, Select, Separator,
  set, Stack, Text, type PanelContext,
} from 'orca'

type Board = { name: string; title: string; detail: string }
type Dest = { workspace: string; label: string; path: string; existing: string | null }
type Approvals = { state: 'off' | 'on' | 'paused' | 'invalid'; config: string; error: string | null; boards: string[]; receiver: string }
/** Who hears of a board (bots.mjs): one of the person's bots, or nobody; and the bot of the automation that gets its approvals. */
type Bot = { id: string; name: string; paused?: boolean }
type Hears = { board: string; title: string; detail: string; bot: Bot | null; chat: string | null; automation: string | null }
/** The chats of its bot, the one that hears (null: a new one), and of what board, bot and chat this is the answer. */
type Chats = { chats: { id: string; title: string }[]; chat: string | null; closed: boolean; of: string }

const boards = atom<Board[] | null>(null)
const dests = atom<Dest[]>([])
const status = atom<Approvals | null>(null)
const title = atom('')
const dest = atom('')
const busy = atom(false)
const problem = atom<string | null>(null)
const hears = atom<Hears[]>([])
const hearsBoard = atom('')
const bots = atom<Bot[] | null>(null)
const botsProblem = atom<string | null>(null)
const chats = atom<Chats | null>(null)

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
    set(chats, null)
    await Promise.all([heard(), askBots()])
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
  ctx.subscriptions.push(plugin.on('agents', () => { void heard() }))
}

async function heard(): Promise<void> {
  try { set(hears, (await plugin.request('bots.boards', {})) as unknown as Hears[]) } catch (e) { set(problem, message(e)) }
  await askChats()
}

const shown = () => read(hears).find((x) => x.board === read(hearsBoard)) ?? read(hears)[0]
const chatsOf = (c: Hears) => `${c.board} ${c.bot?.id} ${c.chat}`

/** Asked to Orca only for another board, bot or chat, or with Refresh. */
async function askChats(): Promise<void> {
  const c = shown()
  if (!c?.bot || read(chats)?.of === chatsOf(c)) return
  try { set(chats, { ...((await plugin.request('bots.chats', { board: c.board })) as unknown as Omit<Chats, 'of'>), of: chatsOf(c) }) } catch (e) { set(botsProblem, `Orca did not list the chats of ${c.bot.name}: ${message(e)}`) }
}

async function askBots(): Promise<void> {
  if (!read(boards)?.length) return
  try { set(bots, (await plugin.request('bots.list', {})) as unknown as Bot[]); set(botsProblem, null) } catch (e) { set(botsProblem, `Orca did not list your bots: ${message(e)}`) }
}

async function choose(board: string, bot: Bot | null, chat?: string | null): Promise<void> {
  try { await plugin.request('bots.set', { board, bot: bot && { id: bot.id, name: bot.name }, ...(chat === undefined ? {} : { chat }) }); set(botsProblem, null) } catch (e) { set(botsProblem, message(e)) }
  await heard()
}

/** The value of the option that chooses nobody, or a new chat: Orca takes no empty one, and no bot or chat has this id. */
const NOBODY = '-'

function WhoHears() {
  const all = read(hears), c = shown()
  if (!c) return null
  const list = read(bots) ?? [], { bot, automation } = c, gone = bot && !list.some((b) => b.id === bot.id), its = read(chats)?.of === chatsOf(c) ? read(chats) : null
  return (
    <Stack gap="sm">
      <Text weight="medium">Who hears what you do on a board</Text>
      {all.length > 1 ? <Select label="Board" value={c.board} options={all.map((x) => ({ value: x.board, label: `${x.title} · ${x.detail}` }))} onChange={(v) => { set(hearsBoard, v); void askChats() }} /> : null}
      {automation ? <Text muted size="xs">{`${automation.replace(/^./, (x) => x.toUpperCase())} hears what you approve on this board, through an Orca automation. It does not hear the rest: your notes, your replies and the cards you send back.`}</Text> : null}
      <Select label={automation ? 'Who hears the rest' : 'Who hears it'} value={bot?.id ?? NOBODY} options={[{ value: NOBODY, label: 'Nobody' }, ...(gone ? [{ value: bot.id, label: bot.name }] : []), ...list.map((b) => ({ value: b.id, label: b.paused ? `${b.name} (paused)` : b.name }))]}
        onChange={(v) => choose(c.board, list.find((b) => b.id === v) ?? null)} />
      {bot && its ? <Select label={automation ? 'Chat for the rest' : 'Chat'} value={its.chat ?? NOBODY} options={[{ value: NOBODY, label: 'A new chat for this board' }, ...its.chats.map((x) => ({ value: x.id, label: x.title }))]} onChange={(v) => choose(c.board, bot, v === NOBODY ? null : v)} /> : null}
      {bot && its?.closed ? <Text muted size="xs">The chat it had was closed. The next message starts a new one.</Text> : null}
      {read(botsProblem) ? <Text tone="danger" size="xs">{read(botsProblem)}</Text> : read(bots)?.length === 0 ? <Text muted size="xs">You have no bots in Orca yet. Make one there, then press Refresh.</Text> : null}
      <Text muted size="xs">{automation ? 'A bot gets it as messages. The automation stays as it is, with its own chat.' : 'A bot is told what you approve, reply, send back and write in the editor. It decides, and starts its own agents.'}</Text>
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
        <IconButton icon="refresh" label="Refresh" variant="ghost" onPress={refresh} />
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
      {read(hears).length ? <Separator /> : null}
      <WhoHears />
      <Separator />
      <AgentApprovals />
    </Stack>
  )
}
