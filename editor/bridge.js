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
      const approve = headers.get('X-Kanvas-Approve'), wrote = headers.get('X-Kanvas-Wrote')
      if (method === 'PUT') return answer(async () => {
        const text = String(opts.body), bytes = new TextEncoder().encode(text)
        const board = bytes.length > CHUNK ? { upload: await send(bytes) } : { text }
        return ask('board.write', Object.assign({ ifMatch: headers.get('If-Match') }, board, approve ? { approve: approve.split(' ') } : {}, wrote ? { wrote: [wrote] } : {}))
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

  // The same for a note the person writes on a card, which the worker tells apart: a reply to a question, a card sent back or
  // only a note.
  page.orcaKanvasWrote = (id, fn) => Object.assign((b) => fn(b), { orcaKanvasWrote: id })

  // The block at the top of a card's panel: what an agent said last, never what the person wrote, which stays in the list, with
  // a question they answered above its answer.
  const byAgent = (n) => n.by !== 'human'
  page.orcaKanvasTop = (t, asks) => { const n = t.notes.findLast(byAgent); return n && (n === asks || !String(n.text || '').startsWith('Question:')) ? n : null }
  // The note whose time the card gives next to `by`, who works on it: the agent's own.
  page.orcaKanvasLast = (t, by) => (by === 'human' ? null : t.notes.findLast(byAgent)) ?? (by && by !== 'human' ? null : t.notes.at(-1))
  // The person had the last word on a card where an agent works.
  const yours = (t) => { const last = t.notes.at(-1); return ['doing', 'review'].includes(t.state) && last?.by === 'human' && (t.started?.by ? t.started.by !== 'human' : t.notes.some(byAgent)) ? last : null }

  // What comes of what the person writes on a card ('note', 'reply', or 'back' from Review): who is told, or that nobody is
  // and why (`none`). Null when they said that nobody works here: they know.
  const heard = (/** @type {any} */ t, /** @type {string} */ kind) => {
    const now = agents?.auto, a = agents?.[t.id.toUpperCase()]
    if (!now || (now.who === 'nobody' && now.chosen)) return null
    const none = now.bot ? null : now.who === 'nobody' ? (now.automation ? `${now.automation} only hears what you approve` : '')
      : kind === 'note' ? 'an agent only hears replies, and cards you send back' : !a || a.why || ['failed', 'lost'].includes(a.state) ? 'no agent was started here on this card' : a.state === 'removed' ? 'the workspace of its agent is gone' : null
    if (none != null) return { none: true, says: `Nobody is told${none && `: ${none}`}` }
    const who = now.bot ?? 'Its agent'
    return { says: now.hold ? `${who} is not told yet: ${now.hold}` : now.bot ? `${who} is told in a few seconds` : `${who} goes on with it ${a.state === 'done' || a.state === 'closed' || a.ended ? 'in a few seconds' : 'when its turn ends'}` }
  }
  // It goes after the words of that action, with a way to choose somebody when nobody is told.
  page.orcaKanvasTold = (/** @type {any} */ t, /** @type {string} */ said, /** @type {string} */ kind) => [said, heard(t, kind)?.says].filter(Boolean).join('. ')
  page.orcaKanvasChoose = (t, kind) => heard(t, kind)?.none && kanvas().h('button', { type: 'button', class: 'link', onclick: (e) => { e.target.closest('.toast').remove(); chooseWho() } }, 'Choose who…')
  page.orcaKanvasNoted = (t, reply) => {
    const { h, toast } = kanvas(), kind = reply ? 'reply' : 'note'
    if (heard(t, kind)) toast([h('span', { class: 'msg' }, `${page.orcaKanvasTold(t, reply ? `Replied to ${t.id}` : `Note saved on ${t.id}`, kind)}.`), page.orcaKanvasChoose(t, kind)], '', 6000)
  }

  // Where a bot is told what a person approves, or an agent starts on each card (the Kanvas panel), what is about to happen
  // goes with the words of that Approve, whose Undo is there. `unmet` is the page's own: the dependencies of a card that are not done.
  page.orcaKanvasThen = (/** @type {any[]} */ tasks, /** @type {(t: any) => string[]} */ unmet, /** @type {string} */ said) => {
    const now = agents?.auto
    if (!now || now.who === 'nobody' || now.automation) return said
    const agentsStart = (n) => (n === 1 ? '1 agent starts' : `${n} agents start`), wait = (n, what) => n > 0 && `${n} ${n === 1 ? 'waits' : 'wait'} for ${what}`
    const blocked = tasks.filter((t) => unmet(t).length).length, first = Math.min(tasks.length - blocked, now.free), [t] = tasks
    const then = now.bot ? (now.hold ? `${now.bot} is not told yet: ${now.hold}` : blocked === tasks.length ? `${now.bot} is told once ${tasks.length > 1 ? 'the cards they wait for are' : `${unmet(t).join(', ')} ${unmet(t).length > 1 ? 'are' : 'is'}`} done` : [`${now.bot} is told in a few seconds`, wait(blocked, 'other cards')].filter(Boolean).join('; '))
      : now.hold ? `No agent starts yet: ${now.hold}`
      : tasks.length > 1 ? [first && `${agentsStart(first)} in a few seconds`, wait(tasks.length - blocked - first, `a place (${now.limit} at once)`), wait(blocked, 'other cards')].filter(Boolean).join('; ')
      : blocked ? `An agent starts once ${unmet(t).join(', ')} ${unmet(t).length > 1 ? 'are' : 'is'} done` : first ? 'An agent starts in a few seconds' : `An agent starts when there is a place: ${now.limit} at once`
    return `${said.replace(/\.$/, '')}. ${then}.`
  }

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
  const WORDS = { starting: 'Starting', working: 'Working', waiting: 'Waiting', blocked: 'Waiting', done: 'Finished', open: 'Open', unknown: 'Unknown', closed: 'Closed', removed: 'Removed', failed: 'Not started', lost: 'Not started', queued: 'Queued', stopped: 'Not started', unsent: 'Not sent' }
  const wordOf = (a) => (a.ended ? 'Ended' : a.state === 'sent' ? `Sent to ${a.agent}` : a.state === 'received' ? `Received by ${a.agent}` : WORDS[a.state])
  const agentSays = (/** @type {any} */ a) => ({
    starting: 'is starting: Orca is making its workspace or running the project\'s setup',
    working: 'is working',
    waiting: 'is waiting for you',
    blocked: 'is waiting for you',
    done: 'has finished its turn',
    open: a.ended ? 'has ended; its terminal is still open' : 'has its terminal open; Orca has no status for it',
    unknown: 'did not answer: Orca could not say how it is',
    closed: 'is gone: its terminal is closed',
    removed: `is gone: its workspace ${a.name} no longer exists`,
    failed: `did not start: ${a.error}`,
    lost: 'did not start: Orca has no workspace for it',
    queued: `${a.bot ? 'is told about this card' : 'starts here by itself'}: ${a.why}`,
    stopped: `${a.bot ? 'was not told about this card' : 'did not start by itself'}: ${a.why}`,
    unsent: `is not told yet: ${a.why}. It is tried every minute`,
    sent: a.why,
    received: a.why,
  })[a.state] + (a.how ? `. ${a.how}` : '')
  // One that is gone says nothing on a card that is done.
  const agentOf = (t) => { const a = agents?.[t.id.toUpperCase()]; return a && (a.live || a.why || t.state !== 'done') ? a : null }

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
    try { await ask('agent.open', { task: t.id, linked: !!agentOf(t)?.linked }) } catch (e) { kanvas().toast(`Could not open the agent of ${t.id}: ${e.message}`, 'error') }
    showAgents()
  }
  // Inside a card, a click or a press on these is theirs: it neither selects nor drags the card.
  const own = (el) => { for (const type of ['pointerdown', 'click', 'dblclick']) el.addEventListener(type, (e) => e.stopPropagation()); return el }
  const drawn = (path) => {
    const el = kanvas().icon('')
    el.firstElementChild.innerHTML = path
    return el
  }
  const terminal = () => drawn('<path d="m5 17 6-5-6-5M13 19h7"/>')

  // In the foot of a card. Tab goes from card to card, as in Kanvas; the same buttons are in the card's panel.
  page.orcaKanvasCard = (t) => {
    const { h, ago } = kanvas(), a = agentOf(t), [pr, ...more] = requests(t)
    return [
      a && (a.why ? h('span', { class: `orca-chip orca-${a.state}`, title: `${a.agent} ${agentSays(a)}` }, terminal(), h('span', {}, wordOf(a))) : own(h('button', { type: 'button', class: `orca-chip orca-${a.state}`, tabindex: -1, title: `${a.agent} ${agentSays(a)}`, 'aria-label': `Agent ${a.agent} ${agentSays(a)}. Go to it`, onclick: () => goTo(t) }, terminal(), wordOf(a)))),
      pr && own(h('a', { class: 'orca-chip', tabindex: -1, draggable: 'false', href: pr.href, title: pr.href, 'aria-label': pr.says }, `${pr.label}${more.length ? ` +${more.length}` : ''}`)),
      yours(t) && h('span', { class: 'orca-yours', title: `The last note is yours:\n${yours(t).text}` }, `You · ${ago(yours(t).at).replace(/ ago$|^just /, '')}`),
    ]
  }
  page.orcaKanvasSays = (t) => { const a = agentOf(t), [pr] = requests(t); return [a && `agent ${wordOf(a).toLowerCase()}`, pr?.says, yours(t) && 'the last note is yours'].filter(Boolean).join(', ') || null }

  // In the card's panel, under where the task stands.
  page.orcaKanvasPanel = (t) => {
    const { h } = kanvas(), a = agentOf(t), list = requests(t)
    if (!a && !list.length) return null
    return h('div', { class: 'orca-links' },
      a && h('div', {}, terminal(), h('span', { class: 'grow' }, `${a.agent}${a.model ? ` (${a.model})` : ''}${a.project ? ` in ${a.project}` : a.linked ? ` in ${a.name}` : ''} ${agentSays(a)}`, a.live || a.linked || a.why || t.state === 'todo' ? null : '. To start another one, move the card back to To do'),
        a.why || ['starting', 'removed', 'lost'].includes(a.state) ? null : h('button', { type: 'button', onclick: () => goTo(t) }, a.terminal ? 'Go to terminal' : 'Open workspace')),
      list.map((r) => h('div', {}, h('a', { href: r.href, 'aria-label': r.says }, r.label), h('span', { class: 'grow' }, new URL(r.href).host))))
  }

  // "Start agent…", on a card that is ready and has no agent there. Nothing starts until the person confirms the
  // project, the agent and the prompt, as shown in the dialog; the worker checks it all again.
  page.orcaKanvasMoves = (t) => (agentOf(t)?.live ? [] : [{ label: 'Start agent…', icon: 'spark', run: () => startAgent(t.id) }])
  // The choices of that dialog, as Orca's own composer has them: quiet buttons, each with the page's menu.
  const FOLDER = '<path d="M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2Z"/>'
  const readable = (x) => (x === 'xhigh' ? 'XHigh' : x[0].toUpperCase() + x.slice(1))
  function pill(name, items) {
    const { h, icon, dropdown } = kanvas()
    const btn = h('button', { type: 'button', class: 'orca-pill', 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: () => {
      dropdown(btn, items().map((x) => (x?.checked == null ? x : { ...x, icon: 'check' })), { cls: 'orca-menu', label: name })
      const menu = /** @type {HTMLElement} */ (document.querySelector('.orca-menu')), at = btn.getBoundingClientRect()
      if (!menu) return // this press closed it
      // What comes late into this one, or changes with what is chosen in it, moves nothing.
      if (menu.querySelector('.orca-models')) Object.assign(menu.style, { width: `${menu.offsetWidth}px`, height: `${menu.offsetHeight}px` })
      if (at.bottom + 6 + menu.offsetHeight > innerHeight - 4) menu.style.top = `${Math.max(4, at.top - 6 - menu.offsetHeight)}px`
      const chosen = /** @type {HTMLElement | null} */ (menu.querySelector('[aria-checked=true]'))
      const first = menu.querySelector('input') ?? chosen
      first?.focus({ preventScroll: true })
      chosen?.scrollIntoView({ block: 'nearest' })
    } })
    btn.says = (what, more, mark) => {
      btn.setAttribute('aria-label', `${name}: ${[what, more].filter(Boolean).join(' ')}`)
      btn.replaceChildren(...[mark, what && h('span', { class: 'orca-what' }, what), more && h('span', { class: 'orca-more' }, more), icon('chevron')].filter(Boolean))
    }
    return btn
  }
  // The box that searches a list: what does not match is hidden, and disabled so the arrows pass over it.
  function search(what, list = '.orca-menu') {
    const { h } = kanvas()
    const buttons = (e) => [...e.target.closest('.orca-menu').querySelectorAll(`${list} button`)]
    return h('input', { type: 'search', placeholder: `Search ${what}`, 'aria-label': `Search ${what}`, spellcheck: 'false',
      oninput: (e) => { for (const x of buttons(e)) x.hidden = x.disabled = !(x.dataset.find ?? x.textContent).toLowerCase().includes(e.target.value.trim().toLowerCase()) },
      onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); buttons(e).find((x) => (e.target.value.trim() ? !x.disabled : x.getAttribute('aria-checked') === 'true'))?.click() } } })
  }
  const choices = (what, items) => (items.length < 9 ? items : [{ node: search(what) }, ...items])

  // What the person chose for a card whose agent did not start, for the next try.
  const kept = new Map()
  async function startAgent(id) {
    const { h, modal, toast, icon, closeMenu } = kanvas()
    let o
    try { o = await ask('agent.options', { task: id }) } catch (e) { return toast(`Could not start an agent on ${id}: ${e.message}`, 'error') }
    if (document.querySelector('dialog[open]')) return // a second click on "Start agent…"
    if (!o.projects.length) return modal(`Start an agent on ${id}`, h('p', {}, 'Orca has no Git project on this computer to work in. Add one to Orca, then come back here.'), { ok: 'Close', cancel: null })
    const was = kept.get(id) ?? o
    // Without Orca's list, an agent can be written: `byHand`.
    const now = { project: o.projects.find((p) => p.id === was.project), agent: was.agent ?? '', byHand: !!o.why && !o.agents.some((a) => a.id === was.agent) }
    if (!now.byHand && !o.agents.some((a) => a.id === now.agent)) now.agent = o.agent
    // Each agent has its own model and effort, so what is chosen for one never goes to another. `other`: written by hand;
    // `had`: what it started with, which stays among the choices.
    const picks = new Map(Object.entries(o.models).map(([a, last]) => {
      const { model, effort } = kept.has(id) && a === was.agent ? was : last
      return [a, { model, effort, other: false, had: { model, effort } }]
    }))
    const pick = () => picks.get(now.agent)
    // What each agent's own tool says: null while it is asked, { models, default }, or { error }. It may come late, so it
    // only adds: what the person chose, and where things are in an open menu, stay.
    const answers = new Map(), asking = new Map()
    let redraw = (/** @type {string} */ _) => {}
    const load = (a) => { asking.set(a, asks(a)) }
    const asks = async (a) => {
      answers.set(a, null)
      answers.set(a, await ask('agent.models', { agent: a }, undefined, 30000).catch((e) => ({ error: e.message })))
      show()
      redraw(a)
    }
    // The row of a model, also by another name its tool takes for it.
    const listed = (model) => { const all = answers.get(now.agent)?.models ?? []; return all.find((x) => x.id === model) ?? all.find((x) => x.aka.includes(model)) }
    const same = (a, b) => a === b || (!!listed(a) && listed(a) === listed(b))
    const levels = (model, p = pick()) => [...new Set([...(listed(model)?.efforts ?? []), ...(same(model, p.had.model) && p.had.effort ? [p.had.effort] : [])])]
    const project = pill('Project', () => choices('projects', o.projects.map((p) => ({ label: [p.name, h('small', {}, p.path)], checked: p === now.project, run: () => { now.project = p; show() } }))))
    const agent = pill('Agent', () => choices('agents', [...o.agents.map((a) => ({ label: a.name, checked: !now.byHand && a.id === now.agent, run: () => { Object.assign(now, { agent: a.id, byHand: false }); show() } })),
      o.why && { label: 'Other…', checked: now.byHand, run: () => { if (!now.byHand) Object.assign(now, { agent: '', byHand: true }); show(); agentId.focus(); agentId.select() } }].filter(Boolean)))
    const model = pill('Model and effort', () => {
      const a = now.agent, p = pick(), known = answers.get(a), { had } = p
      const options = h('div', { class: 'orca-models', role: 'group', 'aria-label': 'Model' }), efforts = h('div', { class: 'orca-efforts', role: 'group', 'aria-label': 'Effort' })
      const item = (label, on, run) => {
        const btn = h('button', { type: 'button', role: 'menuitemradio', onclick: () => { run(); show(); mark() } }, icon('check'), h('span', { class: 'lbl' }, label))
        btn.on = on
        return btn
      }
      // A model leaves the menu open, as it is, to choose the effort in it; the effort closes it.
      const byHand = () => p.other && !listed(p.model) // one that is in the list is its row, however it was written
      const choice = (x, note) => {
        const btn = item([x.name, note && h('small', {}, note)], () => !byHand() && same(p.model, x.id), () => {
          Object.assign(p, { model: x.id, other: false })
          if (x.id && !levels(x.id).includes(p.effort)) p.effort = ''
        })
        btn.dataset.find = [x.name, x.id, ...(x.aka ?? [])].join(' ') // not the note
        return btn
      }
      // The one it started with goes before a list that did not come yet, so that it stays where it is when the list comes.
      const first = had.model && !listed(had.model)
      const draw = () => {
        const said = answers.get(a), focus = [...options.children].indexOf(document.activeElement), top = options.scrollTop
        options.replaceChildren(...[h('div', { class: 'ctx-head' }, 'Model'), choice({ id: '', name: 'Default' }, said?.default),
          first && choice(listed(had.model) ?? { id: had.model, name: had.model }, said?.models?.length && !listed(had.model) && 'not in the list'),
          ...(said?.models ?? []).filter((x) => !first || x !== listed(had.model)).map((x) => choice(x)),
          !said && h('div', { class: 'ctx-head orca-wait', role: 'status' }, `Asking ${nameOf(a)} for its models…`),
          said?.error && h('div', { class: 'ctx-head', role: 'status' }, `${nameOf(a)} gave no list of models: ${said.error}`),
          said?.error && h('button', { type: 'button', role: 'menuitem', onclick: () => { load(a); draw(); (options.querySelector('[aria-checked=true]') ?? options.querySelector('button')).focus() } }, drawn('<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8M21 3v5h-5"/>'), h('span', { class: 'lbl' }, 'Try again'))].filter(Boolean))
        mark()
        if (options.isConnected) box?.dispatchEvent(new Event('input'))
        if (focus > 0) /** @type {HTMLElement | undefined} */ (options.children[focus])?.focus({ preventScroll: true })
        options.scrollTop = top
      }
      const box = known === null || known?.models?.length > 7 ? search('models', '.orca-models') : null
      const other = item('Other…', byHand, () => { closeMenu(true); p.other = true; show(); written.focus(); written.select() })
      let last = null
      const mark = () => {
        let has = p.model && !byHand() ? levels(p.model) : []
        if (p.other && has.length && p.effort) has = [...new Set([...has, p.effort])]
        if (first && !byHand() && same(p.model, had.model)) has = [...new Set([had.effort, ...has].filter(Boolean))] // it stays in its place too
        const head = has.length ? 'Effort' : byHand() ? 'Effort: write it next to the model' : !p.model ? 'Effort: choose a model first' : listed(p.model) ? `${listed(p.model).name} has no effort levels` : 'Effort: its levels are not known'
        if (last !== `${head} ${has}`) {
          last = `${head} ${has}`
          const focus = [...efforts.children].indexOf(document.activeElement)
          efforts.replaceChildren(h('div', { class: 'ctx-head' }, head), ...(has.length ? ['', ...has] : []).map((x) => item(x ? readable(x) : 'Default effort', () => p.effort === x, () => { closeMenu(true); p.effort = x })))
          if (focus > 0) /** @type {HTMLElement | undefined} */ (efforts.children[focus])?.focus({ preventScroll: true })
        }
        for (const btn of [...options.children, other, ...efforts.children]) if (btn.on) btn.setAttribute('aria-checked', String(btn.on()))
      }
      redraw = (late) => { if (late === a && options.isConnected) draw() }
      draw()
      return [box && { node: box }, { node: options }, { node: other }, ...(!known?.models || had.effort || known.models.some((x) => x.efforts.length) ? ['sep', { node: efforts }] : [])]
    })
    const nameOf = (a) => o.agents.find((x) => x.id === a)?.name ?? a
    // Enter ends what is written and goes on to `next`; it does not start the agent.
    const field = (name, max, pattern, title, set, next) => h('input', { class: 'orca-other', 'aria-label': name, placeholder: name, maxlength: max, pattern, title, autocomplete: 'off', spellcheck: 'false', oninput: (e) => { set(e.target.value); show() },
      onkeydown: (e) => { if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); if (e.target.reportValidity()) next().focus() } } })
    const start = () => row.querySelector('.primary')
    const written = field('Model name', 128, '[A-Za-z0-9][\\w.:\\/@+\\[\\]\\-]*', 'Letters, digits and . : / @ + _ - [ ]', (x) => { pick().model = x }, () => level)
    const level = field('Effort, optional', 32, '[A-Za-z][\\w\\-]*', 'Letters, digits, - and _', (x) => { pick().effort = x }, start)
    const agentId = field('Agent id', 64, '[a-z0-9\\-]+', 'Lowercase letters, digits and -', (x) => { now.agent = x }, () => (model.hidden ? start() : model))
    const show = () => {
      const p = pick(), { model: m, effort, other } = p ?? { model: '', effort: '', other: false }, says = m && effort ? readable(effort) : ''
      project.says(now.project?.name ?? 'Choose a project', '', drawn(FOLDER))
      agent.says(now.byHand ? '' : nameOf(now.agent), '', terminal())
      if (now.byHand) agent.setAttribute('aria-label', `Agent: ${now.agent || 'Other'}`)
      model.says(other ? '' : m ? listed(m)?.name ?? m : 'Default model', other ? '' : says)
      if (other) model.setAttribute('aria-label', `Model and effort: ${[m || 'Other', says].filter(Boolean).join(' ')}`)
      model.hidden = !p
      for (const [input, on, value] of /** @type {const} */ ([[written, other, m], [level, other, effort], [agentId, now.byHand, now.agent]])) {
        input.hidden = input.disabled = !on
        input.required = on && input !== level
        if (input.value !== value) input.value = value
      }
      if (p && !answers.has(now.agent)) load(now.agent)
    }
    const prompt = h('textarea', { name: 'prompt', required: true, maxlength: 4096, 'aria-label': 'Prompt', spellcheck: 'false', value: was.prompt })
    prompt.setSelectionRange(0, 0)
    const row = h('div', { class: 'orca-row' }, project, h('span', { class: 'orca-by' }, agentId, agent), h('span', { class: 'orca-model' }, written, level, model))
    show()
    const answer = modal(`Start an agent on ${id}`, h('div', { class: 'orca-ask' }, prompt, row, o.why && h('p', { class: 'orca-why' }, `${o.why} Until then, write the agent's id as Orca has it.`)), { ok: 'Start agent' })
    // The dialog's own buttons, where Orca has them: the one that sends, in the box.
    const form = row.closest('form')
    row.append(form.querySelector('[value=ok]'))
    form.querySelector('.dlg-actions').append(h('p', {}, 'It works in a new branch and worktree of that project, after its setup.'))
    form.addEventListener('submit', (e) => { if (e.submitter?.value === 'ok' && !now.project) { e.preventDefault(); project.click() } })
    if (!await answer) return
    toast(`Starting an agent on ${id}…`)
    const { model: m, effort } = pick() ?? { model: '', effort: '' }
    if (m) await asking.get(now.agent) // its list says which model a short name is
    const chosen = { project: now.project.id, agent: now.agent, model: listed(m)?.id ?? m, effort: m ? effort : '', prompt: prompt.value }
    try {
      const r = await ask('agent.start', { task: id, ...chosen }, undefined, 120000)
      kept.delete(id)
      if (r.error) toast(`The workspace ${r.workspace} was made, but its agent did not start: ${r.error}`, 'error')
      else toast(`Agent started on ${id}, in the workspace ${r.workspace}`)
    } catch (e) {
      kept.set(id, chosen)
      if (['timeout', 'unavailable', 'cancelled'].includes(e.code)) toast(`Orca did not say whether the agent of ${id} started; the card will show it. ${e.message}`)
      else toast(`No agent was started on ${id}: ${e.message}`, 'error')
    }
    showAgents()
  }

  // Who works on this board, always in its header, and a click to choose: what the Kanvas panel sets too.
  const robot = () => drawn('<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 8V4M9 13v2M15 13v2"/>')
  function showCrew() {
    const now = agents?.auto, brand = document.querySelector('header.top > .brand')
    if (!now || !brand) return
    const { h, icon } = kanvas(), { automation, bot } = now, theirs = automation && (automation === 'the automation' ? 'Automation' : automation)
    let btn = /** @type {HTMLElement | null} */ (document.getElementById('orca-crew'))
    if (!btn) brand.after(btn = h('button', { type: 'button', id: 'orca-crew', 'aria-haspopup': 'dialog', onclick: () => chooseWho() }))
    const who = theirs ? (!bot ? theirs : bot === automation ? bot : `${theirs} + ${bot}`) : bot ?? (now.who === 'agent' ? 'Agent per card' : 'Nobody')
    const more = [theirs && !bot && 'approvals only', now.paused && 'paused'].filter(Boolean).join(', ')
    const rest = 'Your notes, replies and cards you send back'
    btn.dataset.tip = `${theirs ? `${automation === 'the automation' ? 'An automation' : automation} hears what you approve here. ${rest} go to ${bot ?? 'nobody'}.` : bot ? `${bot} hears what you approve, reply, send back or write here.` : now.who === 'agent' ? 'An agent starts on each card you approve here.' : 'Nobody hears what you do here: approving only approves.'}${now.hold ? ` Now it waits: ${now.hold}.` : ''} Click to choose.`
    btn.setAttribute('aria-label', `Who works on this board: ${[who, more].filter(Boolean).join(', ')}`)
    btn.classList.toggle('orca-nobody', now.who === 'nobody' && !theirs)
    btn.classList.toggle('orca-long', `${who} ${more}`.length > 12)
    btn.replaceChildren(robot(), h('span', { class: 'orca-what' }, who, more && h('small', {}, h('i', {}, ' · '), more)), icon('chevron'))
  }

  // Only the person's own press on Save or Pause in this dialog changes it.
  async function chooseWho() {
    const { h, modal, toast } = kanvas()
    let mine
    try { [mine] = await ask('auto.boards', {}) } catch (e) { return toast(`Could not read who works on this board: ${e.message}`, 'error') }
    if (document.querySelector('dialog[open]')) return
    const { settings: s, automation } = mine, now = { who: s.who, bot: s.bot, chat: s.chat }
    const change = async (settings, said) => {
      try { await ask('auto.set', settings); toast(said()) } catch (e) { toast(`Nothing was changed: ${e.message}`, 'error') }
      showAgents()
    }
    // The bots, and the chats of the one chosen: { bots, chats, automation }, or { error }; null while Orca is asked.
    let list = null, asked = 0
    const load = async () => {
      const n = ++asked, said = await ask('auto.bots', now.bot ? { bot: now.bot.id } : {}).catch((e) => ({ error: e.message }))
      if (n !== asked) return
      list = said
      show()
    }
    const pickBot = (b) => {
      if (b.id !== now.bot?.id) Object.assign(now, { bot: { id: b.id, name: b.name }, chat: b.id === s.bot?.id ? s.chat : null })
      load()
      show()
    }
    const bot = pill('Bot', () => choices('bots', (list?.bots ?? []).map((b) => ({ label: [b.name, b.paused && h('small', {}, 'paused')], checked: b.id === now.bot?.id, run: () => pickBot(b) }))))
    const chat = pill('Chat', () => choices('chats', [{ id: null, title: 'New chat' }, ...(list?.chats ?? [])].map((c) => ({ label: c.title, checked: c.id === now.chat, run: () => { now.chat = c.id; show() } }))))
    const why = h('p', { class: 'orca-why', role: 'status' }), row = h('div', { class: 'orca-row' }, bot, chat), leaves = h('p', { class: 'orca-why' })
    const show = () => {
      const picked = now.who === 'bot'
      if (picked && !now.bot && list?.automation) return pickBot(list.automation)
      const gone = now.bot && list?.bots && !list.bots.some((b) => b.id === now.bot.id)
      why.textContent = !picked ? '' : !list ? 'Asking Orca for your bots…' : list.error ? `Orca did not list your bots: ${list.error}` : gone ? `${now.bot.name} is no longer in Orca.` : list.bots.length ? '' : 'You have no bots in Orca yet. Make one there, then come back here.'
      row.hidden = !picked || (!now.bot && !list?.bots?.length)
      bot.says(now.bot?.name ?? 'Choose a bot', '', robot())
      chat.hidden = !now.bot
      chat.says(now.chat === null ? 'New chat' : list?.chats?.find((c) => c.id === now.chat)?.title ?? 'This board\'s chat')
      leaves.textContent = s.who === 'nobody' || (now.who === s.who && now.bot?.id === s.bot?.id) ? '' : now.who === 'bot' && s.who === 'bot' ? `What waits for ${s.bot.name} goes to ${now.bot.name}. What ${s.bot.name} already has goes on.` : `${s.who === 'bot' ? `What ${s.bot.name} already has goes on` : 'Agents already working go on'}. What still waits here goes to nobody.`
    }
    const option = (value, label, note, ...more) => {
      const input = h('input', { type: 'radio', name: 'who', value, onchange: () => { now.who = value; if (value === 'bot' && !list) load(); show() } })
      input.checked = now.who === value
      return h('div', { class: 'orca-option' }, h('label', {}, input, h('span', {}, h('b', {}, label), h('small', {}, note))), more)
    }
    const name = agents?.auto?.automation ?? 'the automation', Name = name[0].toUpperCase() + name.slice(1)
    const answer = modal(automation ? 'Who hears the rest' : 'Who works on this board', [
      automation && h('p', {}, `${Name} already hears what you approve here, through an Orca automation. It does not hear your notes, your replies or the cards you send back. Who does?`),
      h('div', { class: 'orca-options', role: 'radiogroup', 'aria-label': automation ? 'Who hears the rest' : 'Who works on this board' },
        option('nobody', 'Nobody', automation ? 'They stay on the card.' : 'Approving only approves. Start agent… is always there.'),
        option('bot', 'A bot', automation ? 'It gets them as messages, in one chat of this board.' : 'It is told what you approve, reply, send back or write here. It decides, and starts its own agents.', row, why),
        s.who === 'agent' && option('agent', 'An agent for each card', 'It starts when you approve the card. Its project, model and limit are in the Kanvas panel, at the side.')),
      leaves,
    ], { ok: 'Save' })
    const form = row.closest('form')
    if (s.who !== 'nobody') {
      form.querySelector('.dlg-actions').append(h('span', { class: 'spacer' }), h('button', { type: 'button', title: s.paused ? null : 'What you do here waits until you resume', onclick: () => {
        form.closest('dialog').close()
        change({ paused: !s.paused }, () => (s.paused ? 'Resumed' : 'Paused: what you do here waits'))
      } }, s.paused ? 'Resume' : 'Pause'))
    }
    form.addEventListener('submit', (e) => { if (e.submitter?.value === 'ok' && now.who === 'bot' && !now.bot) { e.preventDefault(); if (!row.hidden) bot.click() } })
    if (now.who === 'bot' || automation) load()
    show()
    if (!await answer) return
    await change(now.who === 'bot' ? now : { who: now.who }, () => (now.who === 'bot' ? `${now.bot.name} hears ${automation ? 'the rest' : 'what you do here'} from now on` : now.who === 'agent' ? 'An agent works on each card you approve' : automation ? 'Nobody hears the rest' : 'Nobody hears what you do here'))
  }

  // Read again when the worker says an agent changed and, while one is there, every few seconds: a closed terminal or a
  // removed workspace sends no event. Also until the first answer, which a worker that restarts loses.
  let looks = 0
  async function showAgents() {
    const look = ++looks, now = await ask('agent.state', {}).catch(() => null)
    if (document.readyState === 'loading') await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true })) // the page's script is still to run
    if (!now || look !== looks || JSON.stringify(now) === JSON.stringify(agents)) return
    agents = now
    showCrew()
    if (document.querySelector('.board-title')) kanvas()?.render()
  }
  orca.plugin.on?.('agents', () => { if (workspace) showAgents() })
  setInterval(() => { if (workspace && document.visibilityState !== 'hidden' && (!agents || agents.auto?.who !== 'nobody' || Object.values(agents).some((a) => a.live || a.linked || a.why))) showAgents() }, 5000)
  document.head.append(Object.assign(document.createElement('style'), { textContent: `
.orca-chip { flex: none; display: inline-flex; align-items: center; gap: 4px; padding: 0 5px; border: 1px solid var(--border-strong); border-radius: 4px; background: var(--surface); color: var(--text); font: inherit; line-height: 16px; white-space: nowrap; text-decoration: none; }
.card-foot:has(.orca-chip) { gap: 6px; }
a.orca-chip:hover { background: var(--surface-2); text-decoration: underline; }
.orca-working { border-color: var(--doing); }
.orca-waiting, .orca-blocked { border-color: var(--accent); font-weight: 650; }
.orca-chip > span { max-width: 130px; overflow: hidden; text-overflow: ellipsis; }
.orca-yours { flex: none; color: var(--text); }
#orca-crew { flex: 0 9 auto; min-width: 0; max-width: 260px; height: 30px; gap: 5px; padding: 0 7px; }
#orca-crew .orca-what { text-align: left; }
#orca-crew i { font-style: normal; }
#orca-crew small { font-size: inherit; color: var(--muted); }
#orca-crew.orca-nobody { color: var(--muted); }
#orca-crew .icon svg { width: 15px; height: 15px; }
#orca-crew .icon:last-child svg { width: 12px; height: 12px; }
@media (max-width: 1150px), (pointer: coarse) and (max-device-width: 480px), (pointer: coarse) and (max-device-height: 480px) { #orca-crew { order: 1; } }
@media (max-width: 1590px) { header.top:has(.orca-long) :is(.seg, #display) .lbl { display: none; } }
@media (max-width: 640px), (pointer: coarse) { #orca-crew { height: 40px; padding: 0 4px; } }
@media (max-width: 640px) { .brand { flex-basis: auto; } #orca-crew small { display: block; font-size: 11px; line-height: 1.2; } #orca-crew i { display: none; } }
.toast .msg:has(.link) { -webkit-line-clamp: 4; }
.orca-options { display: flex; flex-direction: column; gap: 2px; }
.orca-option { padding: 8px 10px; border: 1px solid transparent; border-radius: 10px; }
.orca-option:has(:checked) { border-color: var(--border-strong); background: var(--surface-2); }
.orca-option label { display: flex; align-items: baseline; gap: 10px; cursor: pointer; }
.orca-option input { flex: none; margin: 0; accent-color: var(--text); translate: 0 2px; }
.orca-option b { display: block; font-weight: 600; }
.orca-option small { color: var(--muted); font-size: 12.5px; line-height: 1.4; }
.orca-option .orca-row { margin: 6px 0 0 16px; }
.dlg .orca-option .orca-pill { color: var(--text); }
.dlg .orca-option .orca-pill:is(:hover, [aria-expanded=true]) { background: color-mix(in srgb, var(--text) 9%, transparent); }
.orca-why:empty { display: none; }
.orca-option .orca-why { margin: 6px 0 0 24px; font-size: 12.5px; }
.orca-done { border-color: var(--done); }
.orca-closed, .orca-removed, .orca-failed, .orca-lost, .orca-queued, .orca-stopped, .orca-unsent, .orca-sent { border-style: dashed; color: var(--muted); }
.orca-links { display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; }
.orca-links > div { display: flex; align-items: center; gap: 8px; }
.orca-links .grow { flex: 1; min-width: 0; color: var(--muted); overflow-wrap: anywhere; }
.orca-links a { color: var(--accent); }
dialog.dlg:has(.orca-ask) { width: min(640px, calc(100vw - 32px)); border-radius: 14px; }
.orca-ask { padding: 6px; border: 1px solid var(--border-strong); border-radius: 12px; background: var(--surface); box-shadow: var(--shadow); }
.orca-ask:has(textarea:focus) { border-color: var(--muted); }
.orca-ask textarea { display: block; width: 100%; height: min(8lh + 12px, 32vh); padding: 6px 8px; border: 0; background: none; font-size: 14px; line-height: 1.5; resize: none; outline: none; }
.orca-row { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; margin-top: 6px; }
.orca-row > .primary { height: 32px; margin-left: 6px; padding: 0 14px; border: 0; border-radius: 16px; background: var(--text); color: var(--surface); font-size: 13px; }
.orca-row > .primary:hover { background: var(--text); opacity: .88; }
.dlg .orca-pill { min-width: 0; max-width: 200px; height: 28px; gap: 5px; padding: 0 8px; border: 0; border-radius: 8px; background: none; color: var(--muted); font-size: 13px; }
.dlg .orca-pill:is(:hover, [aria-expanded=true]) { background: var(--surface-2); color: var(--text); }
.orca-pill .icon svg { width: 14px; height: 14px; }
.orca-what { overflow: hidden; text-overflow: ellipsis; }
.orca-by, .orca-model { display: flex; align-items: center; min-width: 0; }
.orca-model { margin-left: auto; }
.orca-ask > .orca-why { margin: 6px 8px 4px; font-size: 12px; overflow-wrap: anywhere; }
.orca-model .orca-what { color: var(--text); font-weight: 500; }
.dlg .orca-other { field-sizing: content; min-width: 40px; max-width: 200px; height: 28px; padding: 0 4px 0 8px; border: 0; border-radius: 8px; background: none; font-size: 13px; font-weight: 500; }
.dlg .orca-other:focus { background: var(--surface-2); outline: none; }
.dlg-actions:has(> p) { align-items: center; margin: 0; }
.dlg-actions > p { flex: 1; font-size: 12px; }
.ctx-menu.orca-menu { min-width: 180px; max-width: min(420px, calc(100vw - 8px)); max-height: min(440px, calc(100vh - 8px)); overflow-y: auto; border-radius: 10px; }
.orca-menu button { flex: none; flex-direction: row-reverse; border-radius: 6px; }
.ctx-menu.orca-menu button:enabled:is(:hover, :focus-visible) { background: color-mix(in srgb, var(--text) 9%, transparent); outline: none; }
.orca-menu [aria-checked=false] > .icon { visibility: hidden; }
.orca-menu .lbl { display: flex; align-items: baseline; gap: 16px; }
.ctx-menu.orca-menu .lbl small { flex: 1; min-width: 0; margin: 0; overflow: hidden; text-overflow: ellipsis; text-align: right; color: var(--muted); }
.orca-menu .ctx-head { max-width: 300px; overflow-wrap: anywhere; }
.orca-models { display: flex; flex-direction: column; flex: 0 1 auto; min-height: 60px; overflow-y: auto; }
.orca-menu[style*=height] > .orca-models { flex-grow: 1; }
.orca-menu:not([style*=height]) > .orca-models:has([role=status]) { min-width: 300px; min-height: 190px; }
.orca-menu:has(> .orca-models) { overflow: hidden; }
.orca-efforts { display: flex; flex-wrap: wrap; align-content: flex-start; flex: none; width: 0; min-width: 100%; height: 88px; overflow-y: auto; }
.orca-efforts > .ctx-head { width: 100%; }
.ctx-menu.orca-menu .orca-efforts > button { width: auto; gap: 0; padding: 5px 9px; }
.ctx-menu.orca-menu .orca-efforts > button > .icon { display: none; }
.ctx-menu.orca-menu .orca-efforts > [aria-checked=true] { background: var(--surface-2); font-weight: 600; }
.orca-menu input { position: sticky; top: -4px; z-index: 1; flex: none; margin: -4px -4px 4px; padding: 9px 13px; border: 0; border-bottom: 1px solid var(--border); border-radius: 0; font-size: 13px; }
.ctx-menu.orca-menu input:focus { outline: none; border-color: var(--border); }` }))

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
