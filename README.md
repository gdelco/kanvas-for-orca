# Kanvas for Orca

![Kanvas for Orca: a project's task graph in the dark theme, open in an Orca window](images/cover.png)

[Kanvas](https://github.com/XMihura/Kanvas) is a task board that a person shares with their coding agents: one
`kanvas.json` file per project, a Graph view of tasks and their dependencies, a Board view with columns, and a CLI
that agents use to propose, start, note and finish work. This plugin opens that board in an
[Orca](https://www.onorca.dev) editor tab, so you can plan and review next to your agents' terminals.

> **Independent community plugin.** Kanvas for Orca is made by gdelco. It is not made, endorsed or supported by
> the Orca team or by XMihura, the author of Kanvas. The board page is Kanvas 0.5.0, used under its MIT license
> (see [Credits and licenses](#credits-and-licenses)).

| Graph | Board |
| --- | --- |
| ![The Graph view of a sample project, with dependency arrows](images/graph.png) | ![The Board view of the same project, in columns by state](images/board.png) |
| ![The board menu, listing two boards and New board](images/selector.png) | ![The New board dialog](images/new-board.png) |

## What you get

- **The real Kanvas page** (0.5.0), Graph and Board, with its keyboard shortcuts (press `?` in the board), filters,
  YOLO chains, notes, questions, image attachments, undo and redo.
- **One board per project folder**, in its own editor tab. Edits are saved to `kanvas.json` within a second, and
  changes made by the Kanvas CLI or an agent show up in the tab while you look at it.
- **Safe writes.** The plugin takes the same lock file as the Kanvas CLI, writes atomically, and refuses to overwrite
  a version it has not seen: if an agent changed the board in between, the page replays your change on top of the
  agent's version.
- **A board menu** in the board's title (and `Shift+←` / `Shift+→`) to switch between the boards of your Orca
  projects, each in its own tab. Two boards with the same task ids never mix.
- **New board…** from that menu or from the **Kanvas** panel in the right sidebar, in any folder Orca knows. This is
  also how you make your first board: no file has to exist first.
- **Kanvas** in the status bar, with how many things wait for you across your boards (`Kanvas · 2`: agents waiting
  for your reply and tasks to review, as the board's bell counts them; each board in its tooltip), and **Open Kanvas**
  in the command palette.
- **Agents in worktrees write to the project's board.** When Orca starts an agent in a terminal, in a worktree of a
  project whose main checkout has a board, the agent gets `KANVAS_BOARD`, so the Kanvas CLI updates that board: not
  the worktree's own copy of a committed `kanvas.json`, and no `No kanvas.json found here or in any parent directory`
  error when it is not committed. Agents in Orca's chat view are given the board's path instead. See
  [docs/agents.md](docs/agents.md#agents-in-worktrees).
- **Optional agent approvals**, off until you configure them: when you approve a proposed card, an Orca automation of
  yours can pick it up. See [docs/agents.md](docs/agents.md).

## Requirements

- Orca desktop **1.4.248 or newer**, with plugins turned on.
- Project folders on this computer (local workspaces). Remote and SSH workspaces are not offered for boards.
- Optional: the [Kanvas CLI](https://github.com/XMihura/Kanvas#quick-start) (`uv tool install kanvas-board`) for
  agents. The plugin does not need it, and does not ship or install it.

## Install

From Orca's plugin catalog, or with the CLI:

```bash
orca plugin install https://github.com/gdelco/kanvas-for-orca
```

Orca shows the access the plugin asks for (below) and its fingerprint before you enable it.

## Use it

1. Open the **Kanvas** panel in the right sidebar. With no board yet it says so: choose a folder, give the board a
   name and press **Create board**. The board opens in a new tab.
2. Next time, click **Kanvas** in the status bar (or run **Open Kanvas**). It opens the board of the project you are
   in, else the last one you chose, else the first, with the board menu open so you can pick another.
3. A project that already has a `kanvas.json` (for example from `kanvas init`) shows up under **New board** as
   "already has the board …": choosing it only adds the `kanvas.kanvas` file that opens it in Orca.
4. To let agents work on the board, install the Kanvas CLI and run `kanvas init` in the project. Agents then
   propose tasks; you approve them in the board, they start them, add notes and finish them for your review.

## What it writes

Only in folders you chose for a board, and in its own folder:

| Where | What | When |
| --- | --- | --- |
| `<project>/kanvas.json` | The board, in the Kanvas CLI's format | Made by **Create board**; then each edit in the page |
| `<project>/kanvas.kanvas` | A small text file that Orca opens with this plugin (an Orca file association, no data) | **Create board** or adding an existing board |
| `<project>/kanvas-files/` | Images pasted into tasks and notes, named by a hash of their bytes | When you add an image |
| `<project>/kanvas.json.lock`, `*.orca.tmp` | A lock shared with the CLI, and the temporary file of an atomic write | For a moment during each write |
| `~/.kanvas-for-orca/` | Agent approvals: your config and, per configured board, a registry of approvals and claims | Only if you turn agent approvals on |
| `~/.kanvas-for-orca/approvals.mjs` | A copy of the agents' receiver at a path that stays the same across versions, replaced in one step when the plugin changes | Only once your approvals config exists |

It never overwrites an existing file when making a board. Commit `kanvas.json`, `kanvas.kanvas` and `kanvas-files/`
with your project if you want to share the board; nothing else needs to be kept.

## Access and privacy

The plugin runs as a **trusted worker**: Orca starts its code as a Node.js process with your user account's access to
this computer. It uses that access only to read and write the files listed above. It asks Orca for:

- **workspace:read**, to list your projects and find the folders and boards in them;
- **workspace:write**, to open a project and its board tab when you choose a board.

Orca describes these capabilities by everything they allow (for example, renaming workspaces or focusing terminals);
the plugin calls only `workspace.list`, `project.list`, `workspace.readContext`, `workspace.open`, `editor.open` and
`statusBar.update`.

It also handles one hook, `agent.launch.before`, which Orca runs before it starts an agent in a terminal (not in its
chat view). The plugin never refuses or changes the agent's command: it only adds `KANVAS_BOARD` to the environment of
an agent started in a worktree of a local
project with a board (see [docs/agents.md](docs/agents.md#agents-in-worktrees)). It answers within 1.5 seconds; on any
error the launch goes on unchanged.

The board page runs in Orca's isolated editor frame under a strict Content Security Policy: it loads nothing from the
network and talks only to the plugin's worker. The plugin has no telemetry, makes no network requests, opens no
terminals and runs no commands, except one, only when you configure agent approvals: `orca automations run --id
<your automation> --json`, to start the automation you named.

## Limits

- One board per project: the `kanvas.json` at the root of its main checkout, which the repository's worktrees share.
  When the main checkout has none and several worktrees have copies of one board (the same `kanvas.kanvas`, for
  example a committed board), each copy is offered on its own, named by its worktree and folder, and opens and saves
  only that copy. The status bar counts such copies once, from the original (the one with the oldest
  `kanvas.kanvas`); the menu marks the others as `copy`.
- `KANVAS_BOARD` reaches the agents Orca starts in a terminal (a new tab, a new workspace, the CLI, automations,
  orchestration): Orca runs its launch hook for agent terminals only. Agents in Orca's chat view, agents you start by
  hand, sessions Orca restores and ones started before updating are given the board's path instead; see
  [docs/agents.md](docs/agents.md#agents-in-orcas-chat-view-or-started-by-hand).
- Kanvas's own server mode (`kanvas serve`), its phone access and its export are not part of this plugin; use the
  Kanvas CLI for them.
- The page is the Kanvas 0.5.0 page. A newer Kanvas CLI keeps working as long as the board format stays the same;
  the plugin refuses a board it cannot read safely rather than guessing.

## Credits and licenses

- **Kanvas** by [XMihura](https://github.com/XMihura/Kanvas), MIT license. `editor/kanvas.html` is Kanvas's
  `kanvas.html` from tag `v0.5.0` (commit `3038ee1e690ab0fe4ead32042856ce5efbfc29ff`), with the small changes listed
  in `build.mjs` for Orca (see [docs/development.md](docs/development.md)).
- **The Orca integration** (worker, panel, bridge, approvals, tests, icon and images) by gdelco, MIT license.
- The board in the screenshots and tests is a made-up sample project.

See [LICENSE](LICENSE).
