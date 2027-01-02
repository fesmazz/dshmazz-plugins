import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { NOTICE, toolDefinition } from '../src/tool.js'
import { createAgent, createDsh, DSH_VERSIONS } from './fakes/dsh.js'
import { startPlugin } from './helpers/plugin.js'
import { makeHome, openStore, placeArtifact, rootOf, treeOf } from './helpers/store.js'

const create = async (use, options) => (await use({ action: 'create', title: 'Mine', html: '<p>mine</p>' }, options)).value.id
const ABSENT = 'a'.repeat(16)

for (const version of DSH_VERSIONS) {
  test(`${version}: TL-2: an artifact of another workspace is like one that does not exist`, async (t) => {
    const { use, home } = startPlugin(t, version)
    const id = await create(use)
    const other = { agent: createAgent({ id: 'session-2', cwd: makeHome(t) }) }
    const before = treeOf(rootOf(home))
    for (const args of [{ action: 'read' }, { action: 'read', version: 1 }, { action: 'update', baseVersion: 1, html: 'x' }, { action: 'update', baseVersion: 9, title: 'x' }, { action: 'update', baseVersion: 1, replacements: [{ old: 'mine', new: 'x' }] }]) {
      const [foreign, absent] = [await use({ ...args, id }, other), await use({ ...args, id: ABSENT }, other)]
      assert.equal(foreign.value.code, 'not-found')
      assert.deepEqual({ ...foreign, content: 0 }, { ...absent, content: 0 })
      assert.deepEqual(foreign.content, absent.content)
    }
    assert.deepEqual(treeOf(rootOf(home)), before)
    const list = await use({ action: 'list' }, other)
    assert.deepEqual(list.value, { ok: true, notice: NOTICE, rows: [], offset: 0, total: 0 })
    assert.equal((await use({ action: 'list' })).value.total, 1)
  })

  test(`${version}: TL-1: the real folder of the header is the workspace`, async (t) => {
    const { use, workspace, home } = startPlugin(t, version)
    const id = await create(use)
    const link = join(makeHome(t), 'link')
    fs.symlinkSync(workspace, link)
    const through = (cwd) => ({ agent: createAgent({ id: 'session-3', cwd }) })
    assert.equal((await use({ action: 'read', id }, through(link))).value.ok, true)
    assert.equal((await use({ action: 'read', id }, through(`${workspace}/../project/`))).value.ok, true)
    fs.mkdirSync(join(workspace, 'inner'))
    assert.equal((await use({ action: 'read', id }, through(join(workspace, 'inner')))).value.code, 'not-found')
    const own = await create(use, through(link))
    assert.equal(JSON.parse(fs.readFileSync(join(rootOf(home), own, 'meta.json'), 'utf8')).workspace, workspace)
  })

  test(`${version}: TL-1: a changed current folder changes nothing`, async (t) => {
    const { use, agent } = startPlugin(t, version)
    const id = await create(use)
    const elsewhere = makeHome(t)
    const moved = { session: { ...agent.session, cwd: elsewhere }, cwd: elsewhere, workingDirectory: elsewhere }
    assert.equal((await use({ action: 'read', id }, { agent: moved })).value.ok, true)
    assert.equal((await use({ action: 'list' }, { agent: moved })).value.total, 1)
  })

  test(`${version}: TL-1: without a folder every action answers no-workspace`, async (t) => {
    const { use, home, workspace } = startPlugin(t, version)
    const file = join(workspace, 'file')
    fs.writeFileSync(file, '')
    const agents = [createAgent(), createAgent({ cwd: 'relative' }), createAgent({ cwd: join(workspace, 'gone') }), createAgent({ cwd: file }), createAgent({ cwd: `${workspace}\0` }), null, {}]
    for (const agent of agents) {
      for (const args of [{ action: 'create', title: 'x', html: 'x' }, { action: 'update', id: ABSENT, baseVersion: 1, html: 'x' }, { action: 'read', id: ABSENT }, { action: 'list' }]) {
        assert.equal((await use(args, { agent })).value.code, 'no-workspace', args.action)
      }
    }
    assert.ok(!fs.existsSync(rootOf(home)))
  })

  test(`${version}: TL-2: a damaged artifact and one of a newer format are not found and not listed`, async (t) => {
    const { use, home } = startPlugin(t, version)
    await create(use)
    placeArtifact(home, 'b'.repeat(16), '{')
    placeArtifact(home, 'c'.repeat(16), '{"format":2}')
    const before = treeOf(join(rootOf(home), 'b'.repeat(16)))
    for (const id of ['b'.repeat(16), 'c'.repeat(16)]) {
      assert.equal((await use({ action: 'read', id })).value.code, 'not-found')
      assert.equal((await use({ action: 'update', id, baseVersion: 1, html: 'x' })).value.code, 'not-found')
    }
    assert.equal((await use({ action: 'list' })).value.total, 1)
    assert.deepEqual(treeOf(join(rootOf(home), 'b'.repeat(16))), before)
  })

  test(`${version}: names that are no ids are not found`, async (t) => {
    const { use } = startPlugin(t, version)
    for (const id of ['../x', '.', '', '/etc/passwd', '__proto__', 'A'.repeat(16)]) assert.equal((await use({ action: 'read', id })).value.code, 'not-found', id)
  })
}

test('TL-15, BT-28, T13: no preview address for an artifact of another workspace, a damaged one or a Session without a folder', async (t) => {
  const store = openStore(makeHome(t))
  const asked = []
  const dsh = createDsh(DSH_VERSIONS[0])
  dsh.ctx.tools.register(toolDefinition(store, undefined, { preview: async ({ id, version }) => { asked.push(id); return { ok: true, id, version, url: 'http://x' } }, versions: () => ({ plugin: '1' }) }))
  const [here, elsewhere] = [makeHome(t), makeHome(t)]
  const made = async (workspace) => (await store.create({ title: 'x', html: 'x', workspace, sessionId: 's' })).id
  const [own, other] = [await made(here), await made(elsewhere)]
  const use = async (id, cwd = here) => (await dsh.call('artifact', { action: 'preview', id }, { agent: createAgent({ cwd }) })).value
  assert.equal((await use(other)).code, 'not-found')
  assert.deepEqual(await use(other), await use('a'.repeat(16)))
  for (const id of ['../x', '', '__proto__']) assert.equal((await use(id)).code, 'not-found')
  assert.equal((await use(own)).ok, true)
  assert.equal((await dsh.call('artifact', { action: 'preview', id: own }, { agent: createAgent() })).value.code, 'no-workspace')
  assert.equal((await dsh.call('artifact', { action: 'preview', id: own })).value.code, 'no-workspace')
  assert.deepEqual(asked, [own])
})
