// `orca plugin test .`: the sidebar panel against the real worker, on a fresh project with no board and no
// launcher yet (a first run), in a temporary folder.
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as main from '../worker.mjs'
import { limited } from './limits.mjs'
import * as panel from '../panel.tsx'

process.env.KANVAS_FOR_ORCA_HOME = mkdtempSync(path.join(tmpdir(), 'kanvas-approvals-home-'))

test('first run: no board anywhere, the panel makes the first one and lists it; approvals are off', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kanvas-first-'))
  try {
    const worker = limited(await mountWorker(main, { host: mockHost({ results: {
      'workspace.list': { workspaces: [{ id: 'ws1', kind: 'folder', name: 'garden', path: dir, branch: null, hostId: 'local' }], truncated: false },
      'workspace.readContext': { workspaceId: 'ws1', branch: '', displayName: 'garden', terminals: [] },
      'workspace.open': { opened: true },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
    } }) }))
    const via = (name) => (input) => worker.request(name, input, { panel: 'boards' })
    const names = ['boards.list', 'board.destinations', 'approvals.status', 'bots.boards', 'bots.list', 'board.open', 'board.create']
    const p = await mount(panel, { host: mockHost({ requests: Object.fromEntries(names.map((n) => [n, via(n)])) }) })
    await p.settled()
    const drawn = () => JSON.stringify(p.tree())
    assert.ok(p.summary().includes('EmptyState "No Kanvas board yet"'), p.summary().join('\n'))
    assert.match(drawn(), /"Badge".*?"off"/, 'approvals off by default')
    assert.equal(existsSync(path.join(dir, 'kanvas.json')), false)

    await p.type({ label: 'Board name' }, 'Garden plan')
    await p.press({ text: 'Create board' })
    await p.settled()
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'kanvas.json'), 'utf8')).title, 'Garden plan')
    assert.ok(existsSync(path.join(dir, 'kanvas.kanvas')))
    assert.match(drawn(), /"ListItem".*?"title":"Garden plan"/, 'the new board is listed')
    assert.ok(!p.summary().some((x) => x.startsWith('EmptyState')))
    assert.match(drawn(), /already has a board/, 'no folder left without a board')
    assert.deepEqual(worker.host.callsOf('editor.open').length, 1, 'the new board opens in a tab')
    assert.deepEqual(p.errors, [])
    assert.deepEqual(p.warnings, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
