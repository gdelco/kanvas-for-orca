// Builds editor/kanvas.html from the original Kanvas 0.5.0 page by XMihura (MIT), pinned by commit and SHA-256,
// with the few changes the Orca editor needs. Each change must match exactly once, so a different source fails
// instead of drifting. Nothing here runs inside Orca: the plugin ships the built page and never reaches the network.
//
//   node build.mjs                      download the pinned kanvas.html from GitHub, check its SHA-256, write the page
//   node build.mjs --source <file>      the same from a local copy of that file (it must have the same SHA-256)
//   node build.mjs --check              offline: undo the changes on editor/kanvas.html and check the result is
//                                       byte for byte the pinned original (also run by the tests)
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const OUTPUT = fileURLToPath(new URL('./editor/kanvas.html', import.meta.url))
// Kanvas v0.5.0: https://github.com/XMihura/Kanvas/tree/3038ee1e690ab0fe4ead32042856ce5efbfc29ff
export const UPSTREAM_COMMIT = '3038ee1e690ab0fe4ead32042856ce5efbfc29ff'
export const SOURCE_URL = `https://raw.githubusercontent.com/XMihura/Kanvas/${UPSTREAM_COMMIT}/kanvas.html`
export const SOURCE_SHA256 = 'e9f8f5b8a6b137618aea5fd826c38bd1967b0e184ea027dc7e1eaf1d70efdcd1'

// [original text, replacement]. Every replacement is unique in the built page too, so --check can undo it.
export const PATCHES = [
  // Transport: bridge.js routes the page's server requests to the plugin's worker; it must load first.
  ['<script id="kanvas-snapshot" type="application/json"></script>',
    '<script src="bridge.js"></script>\n<script id="kanvas-snapshot" type="application/json"></script>'],
  // Start-up: the editor frame is not served over http, but the server store is the one to use.
  ['else if (location.protocol.startsWith("http")) await open(serverStore());', 'else await open(serverStore()); // orca: always the worker'],
  // No welcome screen (it offers browser file pickers): say why the board did not open.
  ['if (!store) showWelcome();', 'if (!store) orcaKanvasFailed(() => open(serverStore()));'],
  // A read that is refused shows why in the banner, not only a status in a tooltip.
  [': new Error(`server answered ${r.status}`));', ': r.orcaError ? lostError(r.orcaError) : new Error(`server answered ${r.status}`));'],
  // Images come from the worker as blob: URLs.
  ['imageUrl: (ref) => ref,', 'imageUrl: (ref) => orcaKanvasImage(ref, () => render()),'],
  // Phone access needs the Kanvas server.
  ['store.kind === "server" ? { label: "Open on your phone…", icon: "phone", run: phoneDialog } : null,', 'null, // orca: no phone access'],
  // Hints that name the server.
  ['server: "Synced with kanvas.json through the Kanvas server. Agent changes appear within a second.",',
    'server: "Synced with kanvas.json through Orca. Agent changes appear within a second.",'],
  ['const serveHint = (lead) => [lead, h("code", {}, "kanvas serve"), " in the project folder, or ",\n  h("code", {}, "python .agents/skills/kanvas/kanvas.py serve"), " if the command is not installed."];',
    'const serveHint = (lead) => ["Close this tab and open Kanvas again from Orca\'s status bar."];'],
  // The block at the top of a card's panel has what the agent said last, and the card's foot its time: a note the person writes
  // stays in the list, where they wrote it.
  ['(["doing", "review", "done"].includes(vs) ? last :', '(["doing", "review", "done"].includes(vs) ? orcaKanvasTop(t, openQuestion(t)) :'],
  ['const last = t.notes[t.notes.length - 1], by = startedBy(t) || (last && (last.by || "?"));', 'const last = orcaKanvasLast(t, startedBy(t)), by = startedBy(t) || (last && (last.by || "?"));'],
  // What the person writes on a card, for whoever works on the board (the Kanvas panel): a note or a reply, a card sent back
  // from Review, changes asked for. As approvals below, the save names the card; an edited note, or one an agent writes, does not.
  ['const queued = await commit(ops.note(t.id, v), {', 'const reply = openQuestion(t), queued = await commit(orcaKanvasWrote(t.id, ops.note(t.id, v)), {'],
  ['      if (queued && !failed) {\n        images.dispose(); noteBox.value = ""; drafts.note.delete(t.id);\n        noteBox.blur();\n',
    '      if (queued && !failed) {\n        images.dispose(); noteBox.value = ""; drafts.note.delete(t.id);\n        noteBox.blur();\n        orcaKanvasNoted(t, reply);\n'],
  ['const said = document.createTextNode(moveWords(t.state, state)[0].replace("%", t.id));',
    'const words = moveWords(t.state, state)[0].replace("%", t.id), back = state === "todo", said = document.createTextNode(back ? orcaKanvasTold(t, words, "back") : words);'],
  ['const ok = await undoable(ops.state(t.id, seenOf(t), state, note), said,', 'const move = ops.state(t.id, seenOf(t), state, note), ok = await undoable(back ? orcaKanvasWrote(t.id, move) : move, back ? [said, orcaKanvasChoose(t, "back")] : said,'],
  ['undoable(ops.note(t.id, `${CHANGES} ${request}`), `Asked for changes to ${t.id}`, {', 'undoable(orcaKanvasWrote(t.id, ops.note(t.id, `${CHANGES} ${request}`)), [orcaKanvasTold(t, `Asked for changes to ${t.id}`, "note"), orcaKanvasChoose(t, "note")], {'],
  // Explicit approvals (the Approve button and A key; Approve all / Approve N): their change carries the task ids,
  // and the save sends them in a header so the worker can tell an approval from any other write. Their words also say
  // what the approval starts by itself on this board (orcaKanvasThen). Drag, "Move to",
  // undo/redo, YOLO, imports and agent writes carry none. Only used where
  // somebody works on the board (the Kanvas panel) or agent approvals are configured.
  ['{ label: "Approve", icon: "check", run: to("todo"), to: "todo", primary: true }',
    '{ label: "Approve", icon: "check", run: () => undoable(orcaKanvasApproval([t.id], ops.state(t.id, seenOf(t), "todo")), orcaKanvasThen([t], unmet, moveWords(t.state, "todo")[0].replace("%", t.id))), to: "todo", primary: true }'],
  ['return undoable(ops.approve(tasks.map(seenOf)), `Approved ${plural(tasks.length, "proposal")}`);',
    'return undoable(orcaKanvasApproval(tasks.map((t) => t.id), ops.approve(tasks.map(seenOf))), orcaKanvasThen(tasks, unmet, `Approved ${plural(tasks.length, "proposal")}`));'],
  ['`${shown} move to To do, where agents can start them.`', 'orcaKanvasThen(tasks, unmet, `${shown} move to To do, where agents can start them.`)'],
  ['headers: Object.assign({ "Content-Type": "application/json" }, etag ? { "If-Match": etag } : {}),',
    'headers: Object.assign({ "Content-Type": "application/json" }, etag ? { "If-Match": etag } : {}, fn.orcaKanvasApprove ? { "X-Kanvas-Approve": fn.orcaKanvasApprove.join(" ") } : {}, fn.orcaKanvasWrote ? { "X-Kanvas-Wrote": fn.orcaKanvasWrote } : {}),'],
  // Board selector: the page's own board menu, with the Kanvas boards of Orca (bridge.js) as its open boards. A
  // board is named by its workspace id instead of an address, and opens in its own tab.
  ['const boardHere = () => decodeURIComponent(location.pathname.split("/")[1] || "");', 'const boardHere = () => orcaKanvasHere();'],
  ['const boardUrl = (b) => `/${encodeURIComponent(b.name)}/`;', 'const boardUrl = () => "#";'],
  ['const boardLabel = () => board.title || (store?.kind === "server" ? boardHere() : store?.boardName) || "Kanvas";',
    'const boardLabel = () => orcaKanvasLabel(board) || "Kanvas";'],
  ['  location.assign(boardUrl(b));',
    '  try { await orcaKanvasGo(b); } catch (e) { toast(`Could not open ${b.title || b.name}: ${e.message}`, "error"); }'],
  ['const label = (b) => [b.title || b.name, b.title && b.title !== b.name ? h("small", {}, b.name) : null];',
    'const label = (b) => [b.title || b.name, b.detail ? h("small", {}, b.detail) : null];'],
  ['    boards.length ? "sep" : null,\n    store.readOnly ? null : { label: "Rename board"',
    '    store.readOnly ? null : { label: "New board…", icon: "plus", run: () => orcaKanvasCreate() },\n    "sep",\n    store.readOnly ? null : { label: "Rename board"'],
  ['return toast("No other board is open. Run kanvas serve in another project to open its board here too.");',
    'return toast("No other Kanvas board in Orca yet. Make one with New board… in this menu.");'],
  // Opened from the status bar: the menu, with the boards read again. Not over a dialog the person is filling in.
  ['async function switchBoard(step) {', `async function orcaShowBoardMenu() {
  await refreshBoards();
  const btn = $(".board-title");
  if (!btn || document.querySelector("dialog[open]")) return;
  const r = btn.getBoundingClientRect();
  openMenu(r.left, r.bottom + 6, boardMenu(), btn);
  menuEl?.querySelector('[aria-checked="true"]')?.focus({ preventScroll: true });
}
window.orcaKanvasPage = { h, ago, modal, toast, icon, dropdown, closeMenu, render: () => render(), showBoardMenu: orcaShowBoardMenu };

async function switchBoard(step) {`],
  // A menu of a dialog goes in it: outside, an open dialog covers it and takes its clicks.
  ['  document.body.append(menuEl);', '  (document.querySelector("dialog[open]") ?? document.body).append(menuEl);'],
  // A card's agent and pull request (bridge.js): in the foot of the card, in what a screen reader says for it, and
  // in its panel; "Start agent…" next to Start on a card that is ready.
  ['return h("div", { class: "card-foot" }, left, notes ?', 'return h("div", { class: "card-foot" }, left, orcaKanvasCard(t), notes ?'],
  ['LABEL[vs], who || null).join(", ");', 'LABEL[vs], who || null, orcaKanvasSays(t)).join(", ");'],
  ['      nowCard(t, vs, ro, top),', '      nowCard(t, vs, ro, top),\n      orcaKanvasPanel(t),'],
  ['case "todo": return [{ label: "Start", icon: "play", run: to("doing"), to: "doing", primary: true }',
    'case "todo": return [{ label: "Start", icon: "play", run: to("doing"), to: "doing", primary: true }, ...orcaKanvasMoves(t)'],
]

const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const count = (text, part) => text.split(part).length - 1

/** The Orca editor page from the original page's bytes. */
export function build(source) {
  const sha = sha256(source)
  if (sha !== SOURCE_SHA256) throw new Error(`kanvas.html is not the pinned Kanvas 0.5.0 page (sha256 ${sha}, expected ${SOURCE_SHA256})`)
  let out = source.toString('utf8')
  for (const [from, to] of PATCHES) {
    const n = count(out, from)
    if (n !== 1) throw new Error(`expected once, found ${n}: ${from.slice(0, 80)}`)
    out = out.replace(from, () => to)
  }
  return out
}

/** The original page back from the built one: every change undone, last first. Throws if a change is missing
 *  or repeated; the caller compares the SHA-256 of the result with the pin. */
export function unbuild(built) {
  let out = built
  for (const [from, to] of [...PATCHES].reverse()) {
    const n = count(out, to)
    if (n !== 1) throw new Error(`expected the change once, found ${n}: ${to.slice(0, 80)}`)
    out = out.replace(to, () => from)
  }
  return out
}

/** Offline check of the shipped page: it is the pinned original plus exactly the listed changes. */
export function check(built = readFileSync(OUTPUT, 'utf8')) {
  const original = Buffer.from(unbuild(built), 'utf8')
  const sha = sha256(original)
  if (sha !== SOURCE_SHA256) throw new Error(`editor/kanvas.html has changes beyond the listed ones (original would be sha256 ${sha})`)
  if (build(original) !== built) throw new Error('editor/kanvas.html is not what build.mjs makes from the pinned page')
  return sha
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args[0] === '--check') {
    console.log(`ok: editor/kanvas.html is Kanvas 0.5.0 (${UPSTREAM_COMMIT}, sha256 ${check()}) with ${PATCHES.length} listed changes`)
  } else {
    let source
    if (args[0] === '--source' && args[1]) source = readFileSync(args[1])
    else if (!args.length) {
      const res = await fetch(SOURCE_URL)
      if (!res.ok) throw new Error(`${SOURCE_URL}: HTTP ${res.status}`)
      source = Buffer.from(await res.arrayBuffer())
    } else throw new Error('usage: node build.mjs [--source <kanvas.html> | --check]')
    writeFileSync(OUTPUT, build(source))
    check()
    console.log(`wrote ${OUTPUT} from Kanvas 0.5.0 (sha256 ${SOURCE_SHA256} verified)`)
  }
}
