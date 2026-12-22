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
- **Start agent… on a ready card.** Choose the project, the agent (its model and effort too, if you want) and
  the prompt in a dialog, and confirm: Orca makes a workspace there and starts the agent, which works on this card even
  when the board is in another project. See [docs/agents.md](docs/agents.md#start-an-agent-from-a-card).
- **Who works on this board**, always in the board's header: click it to choose. **Nobody**, unless you choose otherwise:
  approving a card only approves it. With **A bot**, one of your Orca bots is told what you approve, reply, send back or
  write, and starts its own agents. With **An agent for each card**, your approval in the editor starts an agent on that card, a
  few at once, and it goes on when you reply to it or send the card back. When you write on a card and nobody is told, the page
  says so. See
  [docs/agents.md](docs/agents.md#2-who-works-on-a-board-nobody-by-default).
- **The card shows its agent and its pull request**: whether the agent you started from it, or the one your bot said it
  started, is working, waiting for you or finished, with a click to its terminal; before that, whether your bot was sent the card
  and has received it; and a link for each pull or merge request in its notes or description.
- **Agents in worktrees write to the project's board.** When Orca starts an agent in a terminal, in a worktree of a
  project whose main checkout has a board, the agent gets `KANVAS_BOARD`, so the Kanvas CLI updates that board: not
  the worktree's own copy of a committed `kanvas.json`, and no `No kanvas.json found here or in any parent directory`
  error when it is not committed. Agents in Orca's chat view are given the board's path instead. See
  [docs/agents.md](docs/agents.md#agents-in-worktrees).
- **Optional agent approvals**, off until you configure them: when you approve a proposed card, an Orca automation of
  yours can pick it up. See [docs/agents.md](docs/agents.md).

## Requirements

- Orca desktop **1.4.259 or newer**, with plugins turned on. That is the first version that lets a plugin create a
  workspace with an agent in it (**Start agent…**).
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
5. Or start one yourself: on a card that is To do with all its dependencies done, choose **Start agent…** in its panel
   or its menu. To have one start on each card you approve, or one of your Orca bots told, choose who works on
   this board in its header (it says **Nobody**) or in the **Kanvas** panel.

## What it writes

In folders you chose for a board, in its own folder, and in the plugin storage Orca keeps for it:

| Where | What | When |
| --- | --- | --- |
| `<project>/kanvas.json` | The board, in the Kanvas CLI's format | Made by **Create board**; then each edit in the page |
| `<project>/kanvas.kanvas` | A small text file that Orca opens with this plugin (an Orca file association, no data) | **Create board** or adding an existing board |
| `<project>/kanvas-files/` | Images pasted into tasks and notes, named by a hash of their bytes | When you add an image |
| `<project>/kanvas.json.lock`, `*.orca.tmp` | A lock shared with the CLI, and the temporary file of an atomic write | For a moment during each write |
| The plugin's storage in Orca | Per board: its path and, for each card you started an agent from, the project, the agent, its model and effort, Orca's ids of its workspace and terminal, and what Orca said if the agent could not start. Also the last agent you chose, and the last model and effort for each. Never the prompt or the card's text, and none of it goes in `kanvas.json` | When an agent starts on a card |
| The plugin's storage in Orca | Per board: who works on it: the bot and its chat, or the project, agent, model, effort and limit of an agent for each card | When you choose it, on the board or in the **Kanvas** panel |
| A temporary folder, `kanvas-models-*` | Nothing: an agent's tool runs in it while it lists its models. Those tools keep their own files as usual | While **Start agent…** asks for the models; then it is removed |
| `~/.kanvas-for-orca/` | Per board, a registry of your approvals and what came of them (ids, times and a hash of each card's title and description), and the path of the workspace where a bot said that an agent works on a card; and your config of agent approvals | Only where somebody works on the board, or if you turn agent approvals on |
| `~/.kanvas-for-orca/approvals.mjs` | A copy of the agents' receiver at a path that stays the same across versions, replaced in one step when the plugin changes | Once your approvals config exists, or a bot is told something |

An agent that starts on a card, from **Start agent…** or by your approval, also makes Orca create a workspace (a new branch
and worktree) in the project you chose, and run that project's setup script if it has one, as when you create a workspace
yourself. The plugin never deletes it.

It never overwrites an existing file when making a board. Commit `kanvas.json`, `kanvas.kanvas` and `kanvas-files/`
with your project if you want to share the board; nothing else needs to be kept.

## Access and privacy

The plugin runs as a **trusted worker**: Orca starts its code as a Node.js process with your user account's access to
this computer. It uses that access only to read and write the files listed above, and to run the commands named
below. It asks Orca for:

- **workspace:read**, to list your projects and find the folders and boards in them;
- **workspace:write**, to open a project and its board tab when you choose a board, and to go to an agent's terminal;
- **workspace:create** and **agent:launch**, to create the workspace and start the agent that you confirm in **Start
  agent…**, or that your approval starts on a board where you chose an agent for each card, and there to start another one in the
  same workspace when you answer and the first has ended;
- **agent:read**, to show on a card how the agent started from it is;
- **storage:own**, to remember which agent each card has on this computer, the last agent, model and effort you chose,
  and who works on each board.

Orca describes these capabilities by everything they allow (for example, renaming workspaces or focusing terminals);
the plugin calls only `workspace.list`, `project.list`, `workspace.readContext`, `workspace.open`, `editor.open`,
`statusBar.update`, `workspace.create`, `agent.launch`, `agents.list`, `terminal.list`, `terminal.focus` and its own storage. It calls
`workspace.create`, or the command of Orca's CLI that does the same on a chosen model (below), only when you press **Start
agent** in the dialog or, on a board where you chose an agent for each card in the **Kanvas** panel, when you approve a card
in the editor. `agent.launch` is only for that kind of board, when you reply on a card or send it back and its agent has ended.
A card moved by YOLO, the Kanvas CLI, an agent or a change of the file never does, and nothing written in a
repository, a board or a card can turn that on or change its agent, model or limit. It asks only about the workspaces of agents started from a card, never reads what is in a terminal, and
hears of an agent's status changes through one event, `agent.status.changed`.

It also handles one hook, `agent.launch.before`, which Orca runs before it starts an agent in a terminal (not in its
chat view). The plugin never refuses or changes the agent's command: it only adds `KANVAS_BOARD` to the environment of
an agent started in a workspace made from a card, or in a worktree of a local project with a board (see
[docs/agents.md](docs/agents.md#agents-in-worktrees)). It answers within 1.5 seconds; on any error the launch goes on
unchanged.

The board page runs in Orca's isolated editor frame under a strict Content Security Policy: it loads nothing from the
network and talks only to the plugin's worker. Links open in your browser, after Orca asks. The plugin does not look a
pull request up: it only recognizes the shape of its address, and says nothing of its state.

The plugin has no telemetry and makes no network requests of its own. It runs only these commands, without a shell; the
agents' own tools among them may ask their provider over the network. The `orca` ones are Orca's own CLI:

- `orca agent installed --json`, when you open the **Start agent…** dialog or choose an agent for each card in the panel, to
  list the agents this computer has (the plugin API has no way to ask);
- the chosen agent's own tool, when that dialog or that part of the panel opens and when you change the agent in it, to list its models and effort
  levels: `claude -p` (its control messages `list_models` and `get_settings`), `codex app-server` (`model/list` and
  `config/read`), `agy models`, `cursor-agent --list-models`, `grok models`, `pi --list-models` or `omp models --json`.
  The full commands and their limits are in [docs/agents.md](docs/agents.md#where-the-models-come-from). No prompt is
  sent. Each one runs in an empty temporary folder, uses your own login, and may ask its provider over the network. From
  your settings, only the name of your default model is kept, in memory for five minutes with the list;
- `orca worktree create --repo=id:<project> --name=<workspace> --no-parent --agent=<agent> --model=<model>
  --effort=<effort> --surface=terminal --prompt=<prompt> --json` (and `--base-branch=<branch>` where Orca finds none),
  only when an agent starts on a card with a model chosen (the plugin API takes none), instead of `workspace.create`.
  Orca takes it as a command of its CLI, not as an action of the plugin. The prompt is an argument of that process:
  until Orca answers, which is after the project's setup, any program or user of this computer that can list its
  processes can read it. Without a model, the prompt goes through the plugin API;
- `git for-each-ref` in the project you chose and, if it has no base branch Orca would find, `orca repo show
  --repo=id:<project> --json`, when an agent starts on a card: they only read which branch the new one can start from;
- `orca bot list --json` and `orca bot chats --bot=<id> --json`, when you choose **A bot** for a board, or open that choice where there is one, to list your bots and the
  chats of the one you chose;
- `orca orchestration send --to=bot:<id> …`, only on a board where you chose a bot, to tell it what you did there
  ([what it says](docs/agents.md#a-bot)); and `orca orchestration send --to=<terminal> …`, only on a board where you chose an
  agent for each card, to tell the agent started on a card that you replied or sent the card back. Both messages have the path of
  the board and the ids of the cards, nothing written in them;
- `orca worktree show --worktree=<workspace> --json`, run by the receiver when your bot says where an agent of its own works on a
  card, to check that Orca has that workspace;
- `orca agent launch`, instead of `agent.launch`, when that agent was started on a chosen model;
- `orca automations show --id=<your automation> --json`, when the panel or a board of your `approvals.json` opens, for the name of
  its bot;
- `orca automations run --id <your automation> --json`, only when you configure agent approvals, to start the automation
  you named.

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
- **Start agent…** works in Git projects on this computer, one agent at a time per card, and the card follows only the
  agent started from it. That agent always runs in a terminal: Orca's plugin API cannot start one as a chat.
- A board can be up to 1 MB and an image up to 10 MB. Orca passes at most 1 MiB at once to an editor, so a larger board
  does not open, and a change that would make it larger is not saved: the page says so, and `kanvas.json` stays as it is.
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
