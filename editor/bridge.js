// Kanvas for Orca: the transport for the original Kanvas page. The page's own server store asks "api/board" and "api/files" with
// fetch, as it does under `kanvas serve`; here those requests go to this plugin's worker instead, which answers
// with the server's statuses and ETags. Nothing reaches the network: other addresses the page knows from the
// server (phone access, other boards' own addresses) answer 404. "/api/boards", the boards the header menu offers,
// is the worker's list of Kanvas boards in Orca; choosing one opens it in its own tab.
(() => {
  'use strict'
  const realFetch = window.fetch.bind(window)
  let workspace = null, launcher = null, folder = '', lastError = null
  const page = /** @type {any} */ (window)
  // The page's own helpers (build.mjs hands them over), for the menu and the dialog this file adds.
  const kanvas = () => page.orcaKanvasPage
  const pause = (ms) => new Promise((r) => setTimeout(r, ms))
  // The page gives up on a read after 10 s, and whatever that read waits for ends with it.
  const within = (/** @type {Promise<any>} */ p, /** @type {AbortSignal | undefined} */ signal) => !signal ? p
    : Promise.race([p, new Promise((_, reject) => { const end = () => reject(new DOMException('aborted', 'AbortError')); signal.aborted ? end() : signal.addEventListener('abort', end, { once: true }) })])
  // Orca takes 120 messages in 10 s from all the pages of this plugin together. One over that never reached the worker:
  // it is sent again when Orca says, or a second later, for up to a minute.
  /** @returns {Promise<any>} */
  const ask = async (name, input, signal, timeoutMs = 20000) => {
    for (const until = Date.now() + 60000; ;) {
      try { return await orca.plugin.request(name, Object.assign({ workspace, launcher }, input), { timeoutMs, signal }) }
      catch (e) {
        if (e?.code !== 'rate_limited' || Date.now() > until) throw e
        await within(pause((e.retryAfterMs ?? 1000) + 50), signal)
      }
    }
  }
  // The board is the one next to the launcher this editor opened (its document, read through Orca's document
  // session and never changed), fixed for as long as the editor stays open. At a cold start the worker or the
  // workspace list may not be ready yet, so the first answer is waited for a little. A tab that is not shown (another
  // workspace's, reloaded) asks again once it shows: the focus is then on its workspace, which tells copies of one
  // board apart.
  const shown = () => new Promise((r) => {
    if (document.visibilityState !== 'hidden') return r(undefined)
    document.addEventListener('visibilitychange', function on() { if (document.visibilityState !== 'hidden') { document.removeEventListener('visibilitychange', on); r(undefined) } })
  })
  const locate = async () => {
    const doc = await orca.document.session()
    for (let i = 0; ; i++) {
      try {
        const r = await ask('board.locate', { launcher: doc.value }, undefined, 5000)
        workspace = r.workspace
        launcher = doc.value
        folder = r.folder || ''
        if (r.selector) showSelector()
        showAgents()
        return r
      } catch (e) {
        if (i >= 10) throw e
        await new Promise((r) => setTimeout(r, 500))
        await shown()
      }
    }
  }
  // Asked again after a failure (the worker restarting as the tab opened), not after a success.
  let located = locate()
  located.catch(() => {})
  const whereabouts = () => (located = located.catch(() => locate()))

  // `orcaError` is for the page's own error for a read (build.mjs), which has only the status otherwise.
  const reply = (r, body) => (lastError = r.status < 300 || r.status === 304 ? null : r.error || null, Object.assign(new Response(r.status === 304 ? null : body ?? r.text ?? JSON.stringify({ error: r.error }),
    { status: r.status, headers: Object.assign({ 'Content-Type': 'application/json' }, r.etag ? { ETag: r.etag } : {}) }), { orcaError: lastError }))
  // A refusal of the worker or of Orca answers with its reason. Only no answer at all goes on as an error, which the
  // page shows as Kanvas having stopped.
  const answer = async (/** @type {() => Promise<any>} */ fn) => {
    try { return reply(await fn()) } catch (e) {
      if (typeof e?.code !== 'string' || ['timeout', 'unavailable', 'cancelled'].includes(e.code)) throw e
      return reply({ status: 400, error: e.message })
    }
  }

  const base64 = (bytes) => {
    let s = ''
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
    return btoa(s)
  }
  // Orca refuses a message over 64 KiB (65,536 bytes of UTF-8, the whole request). This many bytes are 60 KiB in base64.
  const CHUNK = 45 * 1024

  // Sends a board or an image in parts; the worker keeps them until the request that names the upload uses it. After
  // the first 20 parts, 8 a second, which leaves room for the reads of the open boards.
  async function send(/** @type {Uint8Array} */ bytes) {
    const upload = { id: Math.random().toString(36).slice(2), size: bytes.length }
    for (let at = 0; at < bytes.length; at += CHUNK) {
      if (at >= 20 * CHUNK) await pause(125)
      await ask('upload', { launcher: null, id: upload.id, at, data: base64(bytes.subarray(at, at + CHUNK)) })
    }
    return upload
  }

  window.fetch = async (url, opts = {}) => {
    const u = String(url instanceof Request ? url.url : url)
    const method = (opts.method || 'GET').toUpperCase(), headers = new Headers(opts.headers)
    if (u === 'api/board') {
      await within(whereabouts(), opts.signal)
      // An explicit approval (see orcaKanvasApproval) names its tasks; the worker checks this very write approved them.
      const approve = headers.get('X-Kanvas-Approve')
      if (method === 'PUT') return answer(async () => {
        const text = String(opts.body), bytes = new TextEncoder().encode(text)
        const board = bytes.length > CHUNK ? { upload: await send(bytes) } : { text }
        return ask('board.write', Object.assign({ ifMatch: headers.get('If-Match') }, board, approve ? { approve: approve.split(' ') } : {}))
      })
      return answer(() => ask('board.read', { ifNoneMatch: headers.get('If-None-Match') }, opts.signal))
    }
    if (u === '/api/boards' && method === 'GET') {
      await whereabouts()
      try { return reply({ status: 200 }, JSON.stringify(await ask('boards.list', {}))) }
      catch (e) { return reply({ status: 503, error: e.message }) }
    }
    if (u === 'api/files' && method === 'POST') {
      await whereabouts()
      const image = new Uint8Array(await /** @type {Blob} */ (opts.body).arrayBuffer())
      return answer(async () => ({ status: 200, text: JSON.stringify(await ask('image.write', { upload: await send(image) })) }))
    }
    if (/^\/|^api\//.test(u)) return new Response('{"error":"Not available in Orca"}', { status: 404 })
    return realFetch(url, opts)
  }

  // Images of the board (kanvas-files/…) come from the worker as blob: URLs. The page asks for them while it
  // draws, so the first ask starts the read and the page draws again once it has arrived.
  const images = new Map()
  page.orcaKanvasImage = (ref, redraw) => {
    if (images.has(ref)) return images.get(ref)
    images.set(ref, null)
    ;(async () => {
      await whereabouts()
      const parts = []
      let type = null
      for (let offset = 0, size = 1; offset < size;) {
        const r = await ask('image.read', { ref, offset })
        if (!r) return
        const bin = atob(r.data), bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
        parts.push(bytes)
        type = r.type
        size = r.size
        offset += bytes.length
        if (!bytes.length) break
      }
      images.set(ref, URL.createObjectURL(new Blob(parts, { type })))
      redraw()
    })().catch(() => {})
    return null
  }

  // Tags the change of an explicit approval with its task ids. The page passes the same function to its save (and
  // replays it on a 409), so the ids travel with every attempt of that save and with no other one.
  page.orcaKanvasApproval = (ids, fn) => Object.assign((b) => fn(b), { orcaKanvasApprove: ids })

  // The board selector is the page's own board menu (the title in the header), with the boards of Orca under
  // "Open boards". "Open Kanvas" opens it: as this tab opens, or later through the worker's post.
  page.orcaKanvasHere = () => workspace || ''
  // Orca shows the tab just after the worker asks: the menu waits up to 3 s for the tab to be shown, and stays shut
  // in a tab that is not (another tab of the same board).
  async function showSelector() {
    const wait = () => new Promise((r) => setTimeout(r, 100))
    for (let i = 0; i < 100 && !(kanvas() && document.querySelector('.board-title')); i++) await wait()
    for (let i = 0; i < 30 && document.visibilityState === 'hidden'; i++) await wait()
    if (kanvas() && document.visibilityState !== 'hidden') await kanvas().showBoardMenu()
  }
  orca.plugin.on?.('selector', (/** @type {any} */ p) => {
    if (failed) failed()
    else if (workspace && p?.workspace === workspace) showSelector()
  })
  // Another board opens in its own tab; this one, its edits and its sync stay as they are.
  page.orcaKanvasGo = (b) => ask('board.open', { target: b.name })
  // The same rule as humanName() in worker.mjs: the board's title, else its folder's name.
  page.orcaKanvasLabel = (b) => (typeof b?.title === 'string' && b.title.trim()) || folder

  // "New board…": a name and a destination among the folders Orca has that hold no launcher yet (the worker lists
  // them; no path is typed), and an explicit confirmation that names the folder the files go into. A folder that
  // already has a kanvas.json (from `kanvas init`) only gets the launcher; its board is not changed.
  page.orcaKanvasCreate = async (kept = {}) => {
    const { h, modal, toast } = kanvas()
    let dests
    try { dests = await ask('board.destinations', {}) } catch (e) { return toast(`Could not prepare a new board: ${e.message}`, 'error') }
    if (!dests.length) {
      return modal('New board', h('p', {}, 'Every folder and project in Orca on this computer already has a Kanvas board. Add a folder to Orca, then come back here.'), { ok: 'Close', cancel: null })
    }
    const name = h('input', { name: 'title', maxlength: 80, autocomplete: 'off', placeholder: 'For example: Website relaunch', value: kept.title ?? '', 'aria-label': 'Board name' })
    const dest = h('select', { name: 'dest', 'aria-label': 'Folder' }, dests.map((d) => h('option', { value: d.workspace, selected: d.workspace === kept.dest }, `${d.label} · ${d.path}`)))
    const where = h('p', { 'aria-live': 'polite' })
    const show = () => {
      const d = dests.find((x) => x.workspace === dest.value)
      name.disabled = !!d?.existing
      name.required = !d?.existing
      where.textContent = d?.existing
        ? `${d.path} already has a board, "${d.existing}". Kanvas adds only kanvas.kanvas there to open it; kanvas.json is not changed.`
        : `Kanvas will create kanvas.json and kanvas.kanvas in ${d?.path}. No file is overwritten; the board opens in its own tab.`
    }
    dest.addEventListener('change', show)
    show()
    const data = await modal('New board', [
      h('label', { class: 'field' }, 'Name', name),
      h('label', { class: 'field' }, 'Folder', dest),
      where,
    ], { ok: 'Create board' })
    if (!data) return
    const again = { title: String(data.get('title') ?? ''), dest: String(data.get('dest')) }
    try { await ask('board.create', { title: again.title, dest: again.dest }) }
    catch (e) { toast(`Could not create the board: ${e.message}`, 'error'); return page.orcaKanvasCreate(again) }
  }

  // A card's agent (started from it, on this computer) and its pull request. The worker says how each agent is, as
  // Orca tells it; nothing of this is in kanvas.json.
  /** @type {null | Record<string, any>} */
  let agents = null // until the worker says
  const WORDS = { starting: 'Starting', working: 'Working', waiting: 'Waiting', blocked: 'Waiting', done: 'Finished', open: 'Open', unknown: 'Unknown', closed: 'Closed', removed: 'Removed', failed: 'Not started', lost: 'Not started' }
  const agentSays = (/** @type {any} */ a) => ({
    starting: 'is starting: Orca is making its workspace or running the project\'s setup',
    working: 'is working',
    waiting: 'is waiting for you',
    blocked: 'is waiting for you',
    done: 'has finished its turn',
    open: 'has its terminal open; Orca has no status for it',
    unknown: 'did not answer: Orca could not say how it is',
    closed: 'is gone: its terminal is closed',
    removed: `is gone: its workspace ${a.name} no longer exists`,
    failed: `did not start: ${a.error}`,
    lost: 'did not start: Orca has no workspace for it',
  })[a.state]
  // One that is gone says nothing on a card that is done.
  const agentOf = (t) => { const a = agents?.[t.id.toUpperCase()]; return a && (a.live || t.state !== 'done') ? a : null }

  // The pull or merge requests a card links to, newest note first and then the description. The text is anyone's: only
  // an https address with the shape of a request counts, and the link is made again from its host and path.
  const REQUEST = /^((?:\/[\w.~%-]+)+\/(pull|pulls|pull-requests|pullrequest|merge_requests)\/(\d{1,9}))(?:\/|$)/
  function requests(t) {
    const found = new Map()
    for (const text of [...(t.notes || []).map((n) => n.text).reverse(), t.desc]) {
      for (const [raw] of String(text ?? '').matchAll(/https:\/\/[^\s<>"'`()[\]{}|\\]+/g)) {
        let u
        try { u = new URL(raw.replace(/[.,;:!?*_]+$/, '')) } catch { continue }
        const m = REQUEST.exec(u.pathname)
        if (!m || u.username || u.password) continue
        const merge = m[2] === 'merge_requests', href = `https://${u.host}${m[1]}`
        if (!found.has(href)) found.set(href, { href, label: merge ? `MR !${m[3]}` : `PR #${m[3]}`, says: `${merge ? 'Merge' : 'Pull'} request ${m[3]} on ${u.host}` })
      }
    }
    return [...found.values()]
  }

  const goTo = async (t) => {
    try { await ask('agent.open', { task: t.id }) } catch (e) { kanvas().toast(`Could not open the agent of ${t.id}: ${e.message}`, 'error') }
    showAgents()
  }
  // Inside a card, a click or a press on these is theirs: it neither selects nor drags the card.
  const own = (el) => { for (const type of ['pointerdown', 'click', 'dblclick']) el.addEventListener(type, (e) => e.stopPropagation()); return el }
  const terminal = () => {
    const el = kanvas().icon('')
    el.firstElementChild.innerHTML = '<path d="m5 17 6-5-6-5M13 19h7"/>'
    return el
  }

  // In the foot of a card. Tab goes from card to card, as in Kanvas; the same buttons are in the card's panel.
  page.orcaKanvasCard = (t) => {
    const { h } = kanvas(), a = agentOf(t), [pr, ...more] = requests(t)
    return [
      a && own(h('button', { type: 'button', class: `orca-chip orca-${a.state}`, tabindex: -1, title: `${a.agent} ${agentSays(a)}`, 'aria-label': `Agent ${a.agent} ${agentSays(a)}. Go to it`, onclick: () => goTo(t) }, terminal(), WORDS[a.state])),
      pr && own(h('a', { class: 'orca-chip', tabindex: -1, draggable: 'false', href: pr.href, title: pr.href, 'aria-label': pr.says }, `${pr.label}${more.length ? ` +${more.length}` : ''}`)),
    ]
  }
  page.orcaKanvasSays = (t) => { const a = agentOf(t), [pr] = requests(t); return [a && `agent ${WORDS[a.state].toLowerCase()}`, pr?.says].filter(Boolean).join(', ') || null }

  // In the card's panel, under where the task stands.
  page.orcaKanvasPanel = (t) => {
    const { h } = kanvas(), a = agentOf(t), list = requests(t)
    if (!a && !list.length) return null
    return h('div', { class: 'orca-links' },
      a && h('div', {}, terminal(), h('span', { class: 'grow' }, `${a.agent}${a.model ? ` (${a.model})` : ''} in ${a.project} ${agentSays(a)}`, a.live || t.state === 'todo' ? null : '. To start another one, move the card back to To do'),
        ['starting', 'removed', 'lost'].includes(a.state) ? null : h('button', { type: 'button', onclick: () => goTo(t) }, a.terminal ? 'Go to terminal' : 'Open workspace')),
      list.map((r) => h('div', {}, h('a', { href: r.href, 'aria-label': r.says }, r.label), h('span', { class: 'grow' }, new URL(r.href).host))))
  }

  // "Start agent…", on a card that is ready and has no agent there. Nothing starts until the person confirms the
  // project, the agent and the prompt, as shown in the dialog; the worker checks it all again.
  page.orcaKanvasMoves = (t) => (agentOf(t)?.live ? [] : [{ label: 'Start agent…', icon: 'spark', run: () => startAgent(t.id) }])
  // What the person chose for a card whose agent did not start, for the next try.
  const kept = new Map()
  async function startAgent(id) {
    const { h, modal, toast } = kanvas()
    let o
    try { o = await ask('agent.options', { task: id }) } catch (e) { return toast(`Could not start an agent on ${id}: ${e.message}`, 'error') }
    if (document.querySelector('dialog[open]')) return // a second click on "Start agent…"
    if (!o.projects.length) return modal(`Start an agent on ${id}`, h('p', {}, 'Orca has no Git project on this computer to work in. Add one to Orca, then come back here.'), { ok: 'Close', cancel: null })
    const was = kept.get(id) ?? o
    const project = h('select', { name: 'project', required: true }, h('option', { value: '' }, 'Choose a project'),
      o.projects.map((p) => h('option', { value: p.id, selected: p.id === was.project }, `${p.name} · ${p.path}`)))
    // Each agent has its own model and effort, so what is written for one never goes to another.
    const picks = new Map(o.agents.map((a) => [a.id, { model: a.model ?? '', effort: a.effort ?? '' }]))
    if (kept.has(id)) picks.set(was.agent, { model: was.model, effort: was.effort })
    const model = h('input', { name: 'model', list: 'orca-models', maxlength: 128, pattern: '[A-Za-z0-9][\\w.:\\/@+\\[\\]\\-]*', title: 'Letters, digits and . : / @ + _ - [ ]', placeholder: 'The agent\'s default', autocomplete: 'off', spellcheck: 'false' })
    const effort = h('select', { name: 'effort' }), models = h('datalist', { id: 'orca-models' })
    const row = h('div', { class: 'orca-model' }, h('label', { class: 'field' }, 'Model', model, models), h('label', { class: 'field' }, h('span', {}, 'Effort ', h('span', { class: 'hint' }, 'needs a model')), effort))
    const agent = h('select', { name: 'agent', required: true }, o.agents.map((a) => h('option', { value: a.id, selected: a.id === was.agent }, a.name)))
    const fit = () => { effort.disabled = model.disabled || !model.value.trim(); effort.value = effort.disabled ? '' : picks.get(agent.value).effort }
    const show = () => {
      const a = o.agents.find((x) => x.id === agent.value)
      row.hidden = model.disabled = !a.efforts
      models.replaceChildren(...(a.models ?? []).map((m) => h('option', { value: m })))
      effort.replaceChildren(h('option', { value: '' }, 'Default'), ...(a.efforts ?? []).map((e) => h('option', { value: e }, e)))
      model.value = picks.get(a.id).model
      fit()
    }
    agent.addEventListener('change', show)
    row.addEventListener('input', (e) => { picks.get(agent.value)[e.target.name] = e.target.value; fit() })
    show()
    const data = await modal(`Start an agent on ${id}`, [
      h('label', { class: 'field' }, 'Project', project),
      h('label', { class: 'field' }, 'Agent', agent, o.detected ? null : h('span', { class: 'hint' }, 'Orca did not say which agents are installed here; these are common ones.')),
      row,
      h('label', { class: 'field' }, 'Prompt', h('textarea', { name: 'prompt', required: true, maxlength: 4096, rows: 16, spellcheck: 'false', value: was.prompt })),
      h('p', {}, 'Orca makes a workspace for it (a new branch and worktree) in that project, runs the project\'s setup if it has one, and starts the agent there with this prompt.'),
    ], { ok: 'Start agent' })
    if (!data) return
    const chosen = Object.fromEntries(['project', 'agent', 'model', 'effort', 'prompt'].map((k) => [k, String(data.get(k) ?? '')]))
    toast(`Starting an agent on ${id}…`)
    try {
      const r = await ask('agent.start', { task: id, ...chosen }, undefined, 120000)
      kept.delete(id)
      if (r.error) toast(`The workspace ${r.workspace} was made, but its agent did not start: ${r.error}`, 'error')
      else toast(`Agent started on ${id}, in the workspace ${r.workspace}`)
    } catch (e) {
      kept.set(id, chosen)
      if (['timeout', 'unavailable', 'cancelled'].includes(e.code)) toast(`Orca did not say whether the agent of ${id} started; the card will show it`)
      else toast(`No agent was started on ${id}: ${e.message}`, 'error')
    }
    showAgents()
  }

  // Read again when the worker says an agent changed and, while one is there, every few seconds: a closed terminal or a
  // removed workspace sends no event. Also until the first answer, which a worker that restarts loses.
  async function showAgents() {
    const now = await ask('agent.state', {}).catch(() => null)
    if (!now || JSON.stringify(now) === JSON.stringify(agents)) return
    agents = now
    if (document.querySelector('.board-title')) kanvas()?.render()
  }
  orca.plugin.on?.('agents', () => { if (workspace) showAgents() })
  setInterval(() => { if (workspace && document.visibilityState !== 'hidden' && (!agents || Object.values(agents).some((a) => a.live))) showAgents() }, 5000)
  document.head.append(Object.assign(document.createElement('style'), { textContent: `
.orca-chip { flex: none; display: inline-flex; align-items: center; gap: 4px; padding: 0 5px; border: 1px solid var(--border-strong); border-radius: 4px; background: var(--surface); color: var(--text); font: inherit; line-height: 16px; white-space: nowrap; text-decoration: none; }
.card-foot:has(.orca-chip) { gap: 6px; }
a.orca-chip:hover { background: var(--surface-2); text-decoration: underline; }
.orca-working { border-color: var(--doing); }
.orca-waiting, .orca-blocked { border-color: var(--accent); font-weight: 650; }
.orca-done { border-color: var(--done); }
.orca-closed, .orca-removed, .orca-failed, .orca-lost { border-style: dashed; color: var(--muted); }
.orca-links { display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; }
.orca-links > div { display: flex; align-items: center; gap: 8px; }
.orca-links .grow { flex: 1; min-width: 0; color: var(--muted); overflow-wrap: anywhere; }
.orca-links a { color: var(--accent); }
.orca-model { display: grid; grid-template-columns: 2fr 1fr; gap: 12px; }
.orca-model[hidden] { display: none; }` }))

  // Shown instead of the welcome screen, which offers browser-only ways to open a board. A board that could not be
  // read as the tab opened (Orca starting or reloading the plugin at that moment, for example) is read again: every
  // 3 s while the tab is shown, when it is shown or focused again, when Open Kanvas opens it, and with Try again. Only
  // this state retries by itself; a board already open keeps its own sync, and its unsaved edits.
  /** @type {null | (() => void)} */
  let failed = null
  page.orcaKanvasFailed = async (/** @type {() => Promise<void>} */ retry) => {
    let why = null
    // The worker's own refusal says what to do; a board still being looked for does not wait here.
    try { await Promise.race([located, null]) } catch (e) { if (e?.code === 'action_failed' || e?.code === 'conflict') why = e.message }
    const w = document.getElementById('welcome'), card = document.createElement('div'), h = document.createElement('h1')
    const p = document.createElement('p'), again = document.createElement('button')
    card.className = 'welcome-card'
    h.append(document.querySelector('.logo').cloneNode(true), 'Kanvas')
    p.setAttribute('role', 'status')
    p.textContent = lastError || why || 'Kanvas for Orca did not answer while this tab opened (Orca may have been starting or reloading the plugin). This tab tries again by itself. If the board does not appear, check that Kanvas for Orca is enabled in Orca\'s plugins, then choose Try again.'
    again.type = 'button'
    again.textContent = 'Try again'
    card.append(h, p, again)
    w.replaceChildren(card)
    w.hidden = false
    let busy = false
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') failed?.() }, 3000)
    const on = () => { if (document.visibilityState !== 'hidden') failed?.() }
    failed = async () => {
      if (busy) return
      busy = true
      again.disabled = true
      try {
        await retry()
        failed = null
        clearInterval(timer)
        document.removeEventListener('visibilitychange', on)
        removeEventListener('focus', on)
      } catch (e) { /* still unreachable: the next try comes */ }
      busy = false
      again.disabled = false
    }
    again.addEventListener('click', () => failed?.())
    document.addEventListener('visibilitychange', on)
    addEventListener('focus', on)
  }

  // Links in descriptions and notes open in the default browser, with Orca asking first as it does for plugins.
  document.addEventListener('click', (e) => {
    const a = e.target instanceof Element && /** @type {HTMLAnchorElement | null} */ (e.target.closest('a[href]'))
    if (!a || !/^(https?:|mailto:)/i.test(a.getAttribute('href'))) return
    e.preventDefault()
    orca.shell?.openExternal(a.href)
  }, true)

})()
