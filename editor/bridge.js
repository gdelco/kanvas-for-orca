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
  /** @returns {Promise<any>} */
  const ask = (name, input, signal, timeoutMs = 20000) => orca.plugin.request(name, Object.assign({ workspace, launcher }, input), { timeoutMs, signal })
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
  // The page gives up on a read after 10 s: finding the board counts in that time too.
  const within = (/** @type {Promise<any>} */ p, /** @type {AbortSignal | undefined} */ signal) => !signal ? p
    : Promise.race([p, new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }))])

  const reply = (r, body) => (lastError = r.status < 300 || r.status === 304 ? null : r.error || null, new Response(r.status === 304 ? null : body ?? r.text ?? JSON.stringify({ error: r.error }),
    { status: r.status, headers: Object.assign({ 'Content-Type': 'application/json' }, r.etag ? { ETag: r.etag } : {}) }))

  const base64 = (bytes) => {
    let s = ''
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
    return btoa(s)
  }
  const CHUNK = 512 * 1024

  async function upload(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer()), id = Math.random().toString(36).slice(2)
    for (let at = 0; ; at += CHUNK) {
      const done = at + CHUNK >= bytes.length
      const r = await ask('image.write', { upload: id, data: base64(bytes.subarray(at, at + CHUNK)), done })
      if (done) return r.path
    }
  }

  window.fetch = async (url, opts = {}) => {
    const u = String(url instanceof Request ? url.url : url)
    const method = (opts.method || 'GET').toUpperCase(), headers = new Headers(opts.headers)
    if (u === 'api/board') {
      await within(whereabouts(), opts.signal)
      // An explicit approval (see orcaKanvasApproval) names its tasks; the worker checks this very write approved them.
      const approve = headers.get('X-Kanvas-Approve')
      if (method === 'PUT') return reply(await ask('board.write', Object.assign({ ifMatch: headers.get('If-Match'), text: String(opts.body) }, approve ? { approve: approve.split(' ') } : {})))
      return reply(await ask('board.read', { ifNoneMatch: headers.get('If-None-Match') }, opts.signal))
    }
    if (u === '/api/boards' && method === 'GET') {
      await whereabouts()
      try { return reply({ status: 200 }, JSON.stringify(await ask('boards.list', {}))) }
      catch (e) { return reply({ status: 503, error: e.message }) }
    }
    if (u === 'api/files' && method === 'POST') {
      await whereabouts()
      try { return reply({ status: 200 }, JSON.stringify({ path: await upload(opts.body) })) }
      catch (e) { return reply({ status: 400, error: e.message }) }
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
