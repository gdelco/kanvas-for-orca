// Kanvas for Orca, the sidebar panel: the Kanvas boards in Orca, "New board" (also the way to make the first one,
// before any board or launcher exists), and whether agent approvals are on. No build step: Orca compiles it.
import {
  atom, Badge, Button, Code, EmptyState, Field, Heading, IconButton, Input, List, ListItem, plugin, read, Row,
  Select, Separator, set, Stack, Text, type PanelContext,
} from 'orca'

type Board = { name: string; title: string; detail: string }
type Dest = { workspace: string; label: string; path: string; existing: string | null }
type Approvals = { state: 'off' | 'on' | 'paused' | 'invalid'; config: string; error: string | null; boards: string[]; receiver: string }

const boards = atom<Board[] | null>(null)
const dests = atom<Dest[]>([])
const status = atom<Approvals | null>(null)
const title = atom('')
const dest = atom('')
const busy = atom(false)
const problem = atom<string | null>(null)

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

export function setup(_ctx: PanelContext): void {
  void refresh()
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
      <Separator />
      <AgentApprovals />
    </Stack>
  )
}
