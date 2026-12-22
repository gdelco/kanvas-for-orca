# Development

Plain JavaScript and one TSX panel, no dependencies and no build step for Orca. You need Orca 1.4.259 or newer (for
the `orca` CLI) and Node.js 20.6 or newer; `orca plugin test` falls back to the Node built into Orca.

## Layout

| File | What it is |
| --- | --- |
| `orca-plugin.json` | The manifest (v2). |
| `worker.mjs` | The plugin's worker: finds boards, reads and writes `kanvas.json` with the CLI's lock, images, the board menu, New board, Open Kanvas, the status bar item. |
| `agents.mjs` | Agents started from a card: what the dialog offers, the launch, and each card's agent. |
| `models.mjs` | How each agent's own tool is asked for its models and efforts, and how its answer is read. No model or level is written here. |
| `bots.mjs` | Who hears of each board, nobody or one of the person's Orca bots: the choice, the message it gets, and what each card shows. |
| `approvals.mjs` | The registry of what a person approves and writes, for a bot or an automation (docs/agents.md), and the agent's receiver CLI. |
| `panel.tsx` | The **Kanvas** sidebar panel (Orca components). |
| `editor/kanvas.html` | Kanvas 0.5.0's page with the changes in `build.mjs`. Generated: do not edit by hand. |
| `editor/bridge.js` | Loaded by the page first: routes its server requests to the worker, the board menu, New board, Start agent…, a card's agent and pull request, who hears of the board. |
| `build.mjs` | Rebuilds `editor/kanvas.html` from the pinned upstream page. |
| `tools/images.mjs` | Draws `images/icon.png` and `images/cover.png` (from `tools/cover-graph.png`). |
| `test/` | Tests and the made-up sample board (`test/fixtures/trailhead.json`). |

## Rebuild the Kanvas page

`editor/kanvas.html` comes from Kanvas `v0.5.0`, commit `3038ee1e690ab0fe4ead32042856ce5efbfc29ff`, file
`kanvas.html`, SHA-256 `e9f8f5b8a6b137618aea5fd826c38bd1967b0e184ea027dc7e1eaf1d70efdcd1`.

```bash
node build.mjs                       # downloads that file from raw.githubusercontent.com, checks the SHA-256, writes the page
node build.mjs --source kanvas.html  # the same from a copy you downloaded yourself
node build.mjs --check               # offline: undoes the changes and checks the result is the pinned original
```

Each change in `PATCHES` must match exactly once, so a different source fails instead of drifting. The plugin itself
never reaches the network; only `node build.mjs` without `--source` does.

## Checks

From a clean copy of the repository (no `node_modules`, nothing installed):

```bash
orca plugin validate .          # the manifest, images and files, as Orca loads them
orca plugin inspect .           # contributions, access and content hash
orca plugin check .             # renders the panel once and checks the custom editor's files
orca plugin types .             # writes .orca/types (ignored by git)
npm i --no-save --no-package-lock typescript@5 @types/node@22   # only for this check; node_modules/ is ignored
npx tsc -p . --noEmit --typeRoots ./.orca/types,./node_modules/@types \
  --types orca,orca-host,orca-frame,orca-worker,orca-services,orca-testing,node
orca plugin test .              # every test/*.test.mjs
```

`orca plugin test .` runs:

- `test/worker.test.mjs`: the worker against copies of the sample board in temporary folders: reading and writing
  with ETags and conflicts, the lock, refusals, attachments, finding boards, the board menu, two boards with the same
  ids, copies of one board in several worktrees (the oldest first and counted), New board from nothing, boards and
  images sent in parts, and the offline `build.mjs --check`; the
  `agent.launch.before` hook (`KANVAS_BOARD` for agents in worktrees, with the workspace ids Orca really gives the hook
  and `workspace.list`, and with `KANVAS_PY` the whole case in a temporary git repository and worktree); the status
  bar count, its warnings, and that it counts as the page's `waitingIn` does.
- `test/approvals.test.mjs`: agent approvals off by default, on with a config, undo, waiting dependencies,
  claim once, revalidation, the exact `orca automations run` arguments (with a fake `orca` program), and the
  fallback that polls the configured board when its folder cannot be watched (`fs.watch` replaced, nothing exhausted),
  and the receiver's copy in the config folder, run directly and through a linked home folder.
- `test/agents.test.mjs`: agents started from a card, against a stand-in Orca that names a worktree and a terminal
  differently in each place and after a restart: what the dialog offers, cards and projects refused, one agent per card,
  a launch cut short, a chosen model (the exact `orca worktree create` arguments, with a fake `orca-ide` program, and what
  each of its answers means), a slow project setup, a workspace without its agent, a board copied in two worktrees, closed
  terminals, approvals waiting or claimed, and with `KANVAS_PY` the prompt's own commands from another project.
- `test/bots.test.mjs`: who hears of a board, against the stand-in Orca of `test/orca.mjs` (bots, its mail, terminals and
  workspaces, all fake): a bot told by a message, claimed once; replies, cards sent back and notes; a bot paused or gone, a
  closed chat, the chat that the person chooses, a restart; the agent it links to a card; a board with an automation; who may change it; and the panel.
- `test/models.test.mjs`: the models and efforts of each agent, with stand-ins of the agents' tools (`test/tools.mjs`)
  that say what the real ones say: each list, no list, garbage, errors, a login, too much output, one that hangs and what
  it started, one question at a time, and what is kept.
- `test/panel.test.mjs`: the panel on a first run with no board, making the first one; and its long lists: searched, chosen from, and left
  as they are when the panel looks again.
- `test/ui.test.mjs`: the real page in headless Chromium under the editor frame's Content Security Policy, with the
  worker behind it: Graph, Board, editing, creating, dependencies, agent writes during edits, conflicts, reopening,
  approvals, the board menu, switching boards, New board, a hidden tab of a copied board that waits to be shown, a tab
  whose first read is lost while the plugin restarts (it recovers by itself, with Open Kanvas or with Try again; a tab
  with its board open keeps its unsaved text), boards and images larger than a message, Start agent… (with models that come late, fail or are gone) and what a card
  shows of its agent (also in a tab that recovered) and its pull request. Skipped without Chromium.

`test/limits.mjs` puts Orca's own limits on every request of these tests, which `orca/testing` does not have: 64 KiB in
a message, 120 messages in 10 s from all the pages of a plugin, and 1 MiB in an answer. The page sends what does not fit
in a message in parts (`send` in `editor/bridge.js`, `uploads` in `worker.mjs`).

Environment variables:

| Variable | Effect |
| --- | --- |
| `CHROME=/path/to/chromium` | The browser for `ui.test.mjs`, when it is not in a usual place. |
| `KANVAS_PY=/path/to/kanvas.py` | Also checks lock and format compatibility with the Kanvas CLI, and agents in a git worktree or in another project (`kanvas.py` from Kanvas v0.5.0, for example `.agents/skills/kanvas/kanvas.py` after `kanvas init`). Without it those tests are skipped. |
| `KANVAS_UI_SHOTS=/some/dir` | Also saves the listing screenshots (1600×1000, dark theme) there, the cover's Graph (`cover-graph.png`, 1272×834), and a card's agent and its dialog, light and dark (`agent-*.png`). |

The tests never read or write your own boards or `~/.kanvas-for-orca`: they use temporary folders and set
`KANVAS_FOR_ORCA_HOME` to a temporary one.

## Listing images

```bash
KANVAS_UI_SHOTS=/tmp/shots orca plugin test .
cp /tmp/shots/{graph,board,selector,new-board}.png images/ && cp /tmp/shots/cover-graph.png tools/
node tools/images.mjs           # icon.png and cover.png (the cover uses tools/cover-graph.png)
orca plugin validate .
```

## Release

The catalog lists a public GitHub repository with the `orca-plugin` topic and a `vX.Y.Z` tag that matches the
manifest's `version`. After committing, `orca plugin release-entry .` prints the catalog entry for `HEAD`.

The manifest has no `publisher`: Orca takes it from the repository owner, so this plugin installs as `gdelco.kanvas`.
