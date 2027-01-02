import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ID, OTHER_ID, createHost, resultOf, runningCall, settle, start } from './helpers/client-dsh.js'
import { textOf } from './helpers/client-react.js'

const cardMeta = { ok: true, action: 'create', id: ID, version: 1, title: 'Plan' }

/** A host with one artifact. */
function hostWith(options = {}, artifact = {}) {
  const host = createHost(options)
  host.add(ID, artifact)
  return host
}

test('the module loads under the name of the package and registers a tab with a guide entry', async () => {
  const { module, plugin, tabs, slots, opened, unload } = await start()
  assert.equal(module.id, '@fesmazz/dsh-artifacts')
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'])
  assert.equal(tabs[0].kind, 'dsh-artifacts')
  assert.equal(tabs[0].title(), 'Artifacts')
  assert.equal(tabs[0].guide.length, 1)
  assert.notEqual(tabs[0].keepMounted, true)
  assert.deepEqual(slots.map(({ name, key }) => [name, key]), [['sidebar.right.pane.tab', tabs[0].id], ['tool.call.toolview', 'artifact']])
  assert.deepEqual(opened, [], 'TB-12: nothing opens by itself')
  unload()
  assert.deepEqual([tabs.length, slots.length], [0, 0])
})

test('TB-1: status is read once, and there is a card only when the part is on', async () => {
  for (const part of ['off', 'name-taken', 'store-place-unsafe']) {
    const { host, slotOf, mountTab } = await start({ host: createHost({ part }) })
    assert.equal(slotOf('tool.call.toolview'), undefined, part)
    const tab = await mountTab()
    assert.equal(host.countOf('status'), 1)
    assert.equal(host.countOf('list'), 0, 'nothing else is registered then')
    host.status.parts.artifacts = 'on'
    await tab.press('Check again')
    assert.notEqual(slotOf('tool.call.toolview'), undefined)
    assert.ok(tab.has('h2', 'Artifacts'))
    assert.equal(host.countOf('list'), 1)
  }
})

test('TB-1: an answer that comes after the unload registers nothing', async () => {
  const host = createHost()
  const answer = host.fetch
  let release
  host.fetch = async (...args) => {
    await new Promise((done) => { release = done })
    return answer(...args)
  }
  const { slots, unload } = await start({ host })
  unload()
  release()
  await settle()
  assert.deepEqual(slots, [])
})

test('a card that another plugin has for this tool stays', async () => {
  const { slots } = await start({ prepare: ({ ctx }) => ctx.slots.register({ name: 'tool.call.toolview', key: 'artifact', locale: 'x', isForeign: true }, () => null) })
  assert.deepEqual(slots.filter(({ name }) => name === 'tool.call.toolview').map(({ isForeign }) => isForeign), [true])
})

test('TB-2: every address follows the base of the document', async () => {
  const host = hostWith({ pageAllowed: true })
  const { mountTab } = await start({ host, base: 'https://example.test/tools/dsh/' })
  const tab = await mountTab()
  await tab.press('Plan')
  const addresses = [...host.requests.map(({ href }) => href), tab.frame().props.src, ...tab.find('a').map(({ props }) => props.href)]
  assert.ok(addresses.length > 4)
  for (const address of addresses) assert.ok(address.startsWith('https://example.test/tools/dsh/api/dsh-artifacts/'), address)
})

test('TB-4: the frame has exactly the attributes that keep the page apart', async () => {
  const { mountTab } = await start({ host: hostWith({ pageAllowed: true }) })
  const tab = await mountTab()
  await tab.press('Plan')
  const { style, ...attributes } = tab.frame().props
  assert.deepEqual(attributes, {
    src: `https://dsh.example.test/api/dsh-artifacts/page?id=${ID}&v=1`, title: 'Page made by the agent',
    sandbox: 'allow-scripts', allow: '', referrerPolicy: 'no-referrer',
  })
})

test('EN-4: without a passed engine there is no frame and no page address, but the code and the download', async () => {
  for (const engine of ['chromium', 'gecko', 'webkit', 'unknown', 'odd']) {
    const host = hostWith({ engine })
    const { mountTab } = await start({ host })
    const tab = await mountTab()
    assert.match(tab.text(), /Pages are hidden in this browser for now/)
    await tab.press('Plan')
    assert.equal(tab.frame(), undefined)
    assert.match(tab.text(), /safety test has passed/)
    assert.equal(textOfPre(tab), '<p>source 1</p>')
    assert.deepEqual(tab.buttons(), ['← Back to the list', 'Download', 'Delete'])
    assert.equal(tab.find('a').length, 0, 'TB-8')
    assert.equal(host.countOf('page'), 0)
  }
})

const textOfPre = (tab) => tab.find('pre')[0].children.join('')

test('only the exact value true allows a page', async () => {
  const host = hostWith()
  host.status.pageAllowed = 'yes'
  const { mountTab } = await start({ host })
  const tab = await mountTab({ params: { id: ID, version: 1 } })
  assert.equal(tab.frame(), undefined)
})

test('TB-5: this folder first, "All" as a filter with the folder name', async () => {
  const host = createHost()
  host.add(OTHER_ID, { title: 'Elsewhere', here: false, folder: 'other-place', updatedAt: '2027-02-01T10:00:00.000Z' })
  host.add(ID, { title: 'Mine' })
  const { mountTab } = await start({ host })
  const tab = await mountTab({ sessionId: 'session-9' })
  assert.equal(host.requests.find(({ route }) => route === 'list').query.session, 'session-9')
  assert.ok(tab.has('strong', 'Mine') && !tab.has('strong', 'Elsewhere'))
  assert.doesNotMatch(tab.text(), /other-place/)
  await tab.press('All (2)')
  assert.deepEqual(tab.find('li').map((row) => textOf(row).slice(0, 4)), ['Mine', 'Else'])
  assert.match(tab.text(), /other-place/)
})

test('TB-5: an unknown folder shows all and says so', async () => {
  const host = createHost()
  host.add(ID, { title: 'Mine' })
  host.add(OTHER_ID, { title: 'Elsewhere', here: false })
  host.here = null
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  assert.ok(tab.has('strong', 'Mine') && tab.has('strong', 'Elsewhere'))
  assert.match(tab.text(), /not known which folder/)
  assert.deepEqual(tab.buttons().filter((text) => /^(This folder|All)/.test(text)), [])
})

test('TB-6: the tab follows the newest version, and stays on an older one that was picked', async () => {
  const host = hostWith({ pageAllowed: true }, { versions: 2 })
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  await tab.press('Plan')
  const versionOf = () => new URL(tab.frame().props.src).searchParams.get('v')
  assert.equal(versionOf(), '2')
  host.addVersion(ID)
  await tab.set({ isRunning: true })
  await tab.set({ isRunning: false })
  assert.equal(versionOf(), '3')
  await tab.choose(1)
  host.addVersion(ID)
  await tab.set({ isRunning: true })
  await tab.set({ isRunning: false })
  assert.equal(versionOf(), '1')
  assert.match(tab.text(), /This is version 1\. The newest is version 4\./)
  await tab.press('Show the newest')
  assert.equal(versionOf(), '4')
  assert.doesNotMatch(tab.text(), /The newest is/)
  host.addVersion(ID)
  await tab.set({ isRunning: true })
  await tab.set({ isRunning: false })
  assert.equal(versionOf(), '5', 'followed again')
})

test('TB-18: a press that replaces the view moves the focus to its heading, and an update does not', async () => {
  const host = hostWith()
  const { mountTab, window } = await start({ host })
  const tab = await mountTab()
  assert.equal(tab.root.focused(), undefined, 'TB-12: no focus without a press')
  await tab.press('Plan')
  assert.equal(textOf(tab.root.focused()), 'Plan')
  window.fire('focus')
  await settle()
  assert.equal(textOf(tab.root.focused()), 'Plan')
  await tab.press('← Back to the list')
  assert.equal(textOf(tab.root.focused()), 'Artifacts')
})

test('TB-7, T26: one press of restore or delete changes nothing and says what will happen', async () => {
  const host = hostWith({}, { versions: 3 })
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  await tab.press('Plan')
  assert.ok(!tab.buttons().includes('Restore'), 'not on the newest version')
  await tab.choose(1)
  await tab.press('Restore')
  assert.equal(host.countOf('restore'), 0)
  assert.match(tab.text(), /Plan.*Version 1 will be copied/s)
  assert.equal(tab.root.focused().props.role, 'group')
  await tab.press('Cancel')
  await tab.press('Delete')
  assert.equal(host.countOf('delete'), 0)
  assert.match(tab.text(), /cannot be undone/)
  assert.match(tab.text(), /Newest version: 3/)
  await tab.choose(2)
  assert.ok(!tab.buttons().includes('Delete for good'), 'another choice ends the question')
})

test('TB-7: the second press restores on the version that was the newest at the first one', async () => {
  const host = hostWith({ pageAllowed: true }, { versions: 3 })
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  await tab.press('Plan')
  await tab.choose(1)
  await tab.press('Restore')
  await tab.press('Restore version 1')
  const request = host.requests.find(({ route }) => route === 'restore')
  assert.deepEqual([request.method, request.headers, request.body], ['POST', { 'content-type': 'application/json' }, { id: ID, version: 1, baseVersion: 3 }])
  assert.match(tab.text(), /version 4 is the newest now/)
  assert.match(tab.frame().props.src, /v=4$/)
  assert.match(tab.text(), /restored by you from version 1/)

  await tab.choose(2)
  await tab.press('Restore')
  host.addVersion(ID)
  await tab.press('Restore version 2')
  assert.match(tab.text(), /changed in the meantime/)
  assert.equal(host.artifacts.get(ID).versions.length, 5)
})

test('TB-7: the second press deletes, goes back to the list and moves the focus there', async () => {
  const host = hostWith()
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  await tab.press('Plan')
  await tab.press('Delete')
  await tab.press('Delete for good')
  assert.deepEqual(host.requests.find(({ route }) => route === 'delete').body, { id: ID })
  assert.match(tab.text(), /The page was deleted/)
  assert.match(tab.text(), /Nothing here yet/)
  assert.equal(tab.root.focused().type, 'h2')
})

test('a change is sent once, also when it is pressed again before the answer', async () => {
  const host = hostWith()
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  await tab.press('Plan')
  await tab.press('Delete')
  const [second] = tab.all((node) => node.type === 'button' && node.children.join('') === 'Delete for good')
  second.props.onClick({})
  second.props.onClick({})
  await settle()
  assert.equal(host.countOf('delete'), 1)
})

test('TB-8: a new tab has no opener', async () => {
  const { mountTab } = await start({ host: hostWith({ pageAllowed: true }) })
  const tab = await mountTab()
  await tab.press('Plan')
  const [link] = tab.find('a', 'Open in new tab')
  assert.equal(link.props.target, '_blank')
  assert.equal(link.props.rel, 'noopener noreferrer')
})

test('TB-9: the first press on download only says that a file has fewer protections', async () => {
  const host = hostWith({}, { versions: 2 })
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  await tab.press('Plan')
  await tab.press('Download')
  assert.match(tab.text(), /fewer protections/)
  const [link] = tab.find('a', 'Download the file')
  assert.equal(link.props.href, `https://dsh.example.test/api/dsh-artifacts/download?id=${ID}&v=2`)
  await tab.press('Download the file')
  await tab.press('Cancel')
  assert.equal(tab.find('a', 'Download').length, 1, 'said once')
})

test('TB-10: the list is read when the tab appears, the run ends, the window gets the focus and a call ends', async () => {
  const host = hostWith()
  const { mountTab, mountCard, window } = await start({ host })
  const tab = await mountTab({ isVisible: false })
  assert.equal(host.countOf('list'), 0)
  await tab.set({ isVisible: true })
  assert.equal(host.countOf('list'), 1)
  await tab.set({ isRunning: true })
  assert.equal(host.countOf('list'), 1)
  await tab.set({ isRunning: false })
  assert.equal(host.countOf('list'), 2)
  window.fire('focus')
  await settle()
  assert.equal(host.countOf('list'), 3)
  const card = mountCard(runningCall)
  await card.set(resultOf(cardMeta))
  assert.equal(host.countOf('list'), 4)
  mountCard(resultOf(cardMeta))
  await settle()
  assert.equal(host.countOf('list'), 4, 'an old card of the chat is no news')
  await tab.set({ isVisible: false })
  window.fire('focus')
  await settle()
  assert.equal(host.countOf('list'), 4)
  assert.equal(window.count('focus'), 0)
})

test('calls that come while the list is read become one more round', async () => {
  const host = hostWith()
  const { mountTab, window } = await start({ host })
  await mountTab()
  for (let i = 0; i < 5; i++) window.fire('focus')
  await settle()
  assert.equal(host.countOf('list'), 3)
})

test('TB-11: the change number is asked every 5 seconds only while the tab is visible and the Session runs', async () => {
  const host = hostWith()
  const { mountTab, clock, document } = await start({ host })
  const tab = await mountTab()
  assert.equal(clock.count(), 0)
  await tab.set({ isRunning: true })
  const before = { revision: host.countOf('revision'), list: host.countOf('list') }
  await clock.pass(4999)
  assert.equal(host.countOf('revision'), before.revision)
  await clock.pass(15_001)
  assert.equal(host.countOf('revision'), before.revision + 4)
  assert.equal(host.countOf('list'), before.list, 'nothing changed')
  host.add(OTHER_ID, { title: 'Second' })
  await clock.pass(5000)
  assert.equal(host.countOf('list'), before.list + 1)
  assert.ok(tab.has('strong', 'Second'))

  document.visibilityState = 'hidden'
  document.fire('visibilitychange')
  await settle()
  assert.equal(clock.count(), 0)
  document.visibilityState = 'visible'
  document.fire('visibilitychange')
  await settle()
  assert.equal(clock.count(), 1)
  await tab.set({ isVisible: false })
  assert.equal(clock.count(), 0)
  await tab.set({ isVisible: true })
  assert.equal(clock.count(), 1)
  tab.root.unmount()
  assert.equal(clock.count(), 0)
})

test('TB-11: a tab that is taken away while the number is asked starts no new timer', async () => {
  const host = hostWith()
  const { mountTab, clock } = await start({ host })
  const tab = await mountTab({ isRunning: true })
  const passed = clock.pass(5000)
  tab.root.unmount()
  await passed
  await settle()
  assert.equal(clock.count(), 0)
})

test('TB-12: "Open" on the card opens the tab with id and version', async () => {
  const { mountCard, opened, ctx } = await start()
  const card = mountCard(resultOf(cardMeta))
  assert.deepEqual(opened, [])
  await card.press('Open')
  assert.deepEqual(opened, [{ kind: 'dsh-artifacts', params: { id: ID, version: 1 } }])
  ctx.sidebarRight.hasSession = false
  await card.press('Open')
  assert.equal(opened.length, 1)
})

test('TB-12: the tab opens what the card names, and each press counts', async () => {
  const host = hostWith({ pageAllowed: true }, { versions: 3 })
  const { mountTab } = await start({ host })
  const tab = await mountTab({ params: { id: ID, version: 2 } })
  assert.match(tab.frame().props.src, /v=2$/)
  await tab.open({ id: ID, version: 3 })
  assert.match(tab.frame().props.src, /v=3$/)
  host.addVersion(ID)
  await tab.set({ isRunning: true })
  await tab.set({ isRunning: false })
  assert.match(tab.frame().props.src, /v=4$/, 'the newest version is followed')
  await tab.open({ id: ID, version: 99 })
  assert.match(tab.frame().props.src, /v=4$/)
  for (const params of [undefined, null, 'x', { id: '../x' }, { id: ID.toUpperCase() }]) await tab.open(params)
  assert.match(tab.frame().props.src, /v=4$/, 'a wrong shape changes nothing')
})

test('TB-13: the card shows action, title and version', async () => {
  const { mountCard } = await start()
  for (const [action, text] of [['create', 'Page created'], ['update', 'Page updated'], ['read', 'Page read']]) {
    const card = mountCard(resultOf({ ...cardMeta, action, version: 4 }))
    assert.match(card.text(), new RegExp(`${text}Plan · Version 4`))
    assert.deepEqual(card.buttons(), ['Open'])
  }
  const list = mountCard(resultOf({ ok: true, action: 'list' }))
  assert.match(list.text(), /Pages listed/)
  assert.deepEqual(list.buttons(), [])
  assert.match(mountCard(runningCall).text(), /Working on a page/)
  assert.match(mountCard({ phase: 'preparing', block: { phase: 'preparing', name: 'artifact' } }).text(), /Working on a page/)
})

test('TB-13: a failure shows its message as text and no "Open"', async () => {
  const { mountCard } = await start()
  const refused = mountCard(resultOf({ ok: false, action: 'update', code: 'version-conflict', message: 'The latest version is 3.' }))
  assert.match(refused.text(), /The call failedThe latest version is 3\./)
  const broken = mountCard(resultOf(undefined, { isError: true, content: [{ type: 'text', text: 'Error: the call was aborted' }, { type: 'image' }] }))
  assert.match(broken.text(), /Error: the call was aborted/)
  const silent = mountCard(resultOf(undefined, { isError: true, content: [] }))
  assert.match(silent.text(), /ended without details/)
  for (const card of [refused, broken, silent]) assert.deepEqual(card.buttons(), [])
})

test('TB-13: an object of a wrong shape gives a plain card without "Open"', async () => {
  const { mountCard } = await start()
  for (const meta of [
    undefined, null, [], 'text', {}, { ok: 'true', action: 'create', id: ID }, { ...cardMeta, id: 'short' }, { ...cardMeta, id: undefined }, { ...cardMeta, version: 0 }, { ...cardMeta, version: '1' },
    { ...cardMeta, title: { toString: 1 } }, { ...cardMeta, action: 'delete' }, { ...cardMeta, action: 'toString' }, { ok: false, code: 'x' },
  ]) {
    const card = mountCard(resultOf(meta))
    assert.match(card.text(), /ended without details/)
    assert.deepEqual(card.buttons(), [])
  }
})

test('the card keeps the way of DSH to inspect a call', async () => {
  const { mountCard } = await start()
  let count = 0
  const card = mountCard({ ...resultOf(cardMeta), inspect: () => { count++ } })
  await card.press('Details')
  assert.equal(count, 1)
})

test('TB-14, T24: after a reload of DSH no page is loaded', async () => {
  const host = hostWith({ pageAllowed: true })
  const first = await start({ host })
  const open = await first.mountTab()
  await open.press('Plan')
  assert.ok(open.frame())
  // DSH keeps the open tab, but not what it was opened with.
  const { mountTab } = await start({ host })
  const tab = await mountTab({ revision: 0 })
  assert.equal(tab.frame(), undefined)
  assert.ok(tab.has('strong', 'Plan'))
})

test('TB-14: a tab that was hidden keeps its choice and offers the page, but does not load it', async () => {
  const host = hostWith({ pageAllowed: true }, { versions: 2 })
  const { mountTab } = await start({ host })
  const tab = await mountTab({ params: { id: ID, version: 1 } })
  await tab.set({ isVisible: false })
  assert.equal(tab.frame(), undefined, 'the page stops')
  await tab.set({ isVisible: true })
  assert.equal(tab.frame(), undefined)
  await tab.press('Show page')
  assert.match(tab.frame().props.src, /v=1$/)
  tab.root.unmount()

  // DSH unmounts a hidden body and mounts it again with the same navigation.
  const again = await mountTab({ signal: tab.signal, params: { id: ID, version: 1 } })
  assert.equal(again.frame(), undefined)
  assert.match(again.text(), /This is version 1/)
  await again.press('Show page')
  assert.ok(again.frame())
})

test('the code view loads the text of the version on view, and again after a failure', async () => {
  const host = hostWith({ pageAllowed: true }, { versions: 2 })
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  await tab.press('Plan')
  assert.equal(host.countOf('source'), 0)
  host.failures.source = { code: 'damaged', status: 409 }
  await tab.press('Code')
  assert.equal(tab.frame(), undefined)
  assert.match(tab.text(), /files of this page or version are damaged/)
  delete host.failures.source
  await tab.press('Try again')
  assert.equal(textOfPre(tab), '<p>source 2</p>')
  await tab.choose(1)
  assert.equal(textOfPre(tab), '<p>source 1</p>')
  await tab.press('Page')
  assert.match(tab.frame().props.src, /v=1$/)
})

test('a late answer for another version or artifact is dropped', async () => {
  const host = hostWith({}, { versions: 2 })
  host.add(OTHER_ID, { title: 'Second' })
  const answer = host.fetch
  let held = []
  host.fetch = async (...args) => {
    const result = await answer(...args)
    if (/\/(?:source|meta)\?/.test(args[0])) await new Promise((done) => held.push({ address: args[0], done }))
    return result
  }
  const release = async (fits) => {
    for (const { done } of held.filter(({ address }) => address.includes(fits))) done()
    held = held.filter(({ address }) => !address.includes(fits))
    await settle()
  }
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  await tab.press('Plan')
  await release('meta')
  await tab.choose(1)
  await release('v=1')
  await release('v=2')
  assert.equal(textOfPre(tab), '<p>source 1</p>')
  await tab.press('← Back to the list')
  await tab.press('Plan')
  await tab.press('← Back to the list')
  await tab.press('Second')
  await release(OTHER_ID)
  await release(ID)
  assert.ok(tab.has('h2', 'Second'))
})

test('a damaged artifact can be deleted after a second press, and one of a newer format cannot', async () => {
  const host = createHost()
  host.broken = [{ id: ID, damaged: true }, { id: OTHER_ID, newerFormat: true }]
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  await tab.press('All (2)')
  assert.match(tab.text(), /Update the plugin/)
  assert.equal(tab.buttons().filter((text) => text === 'Delete').length, 1)
  await tab.press('Delete')
  assert.equal(host.countOf('delete'), 0)
  await tab.press('Delete for good')
  assert.deepEqual(host.broken, [{ id: OTHER_ID, newerFormat: true }])

  host.failures.meta = { code: 'newer-format', status: 409 }
  await tab.open({ id: OTHER_ID })
  assert.match(tab.text(), /Update the plugin/)
  assert.deepEqual(tab.buttons(), ['← Back to the list'])
  host.failures.meta = { code: 'damaged', status: 409 }
  await tab.open({ id: ID })
  await tab.press('Delete')
  assert.ok(tab.buttons().includes('Delete for good'))
})

test('an artifact that was deleted meanwhile says so and leads back to the list', async () => {
  const host = hostWith({ pageAllowed: true })
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  await tab.press('Plan')
  host.artifacts.clear()
  await tab.set({ isRunning: true })
  await tab.set({ isRunning: false })
  assert.match(tab.text(), /no longer there/)
  assert.equal(tab.frame(), undefined)
  await tab.press('← Back to the list')
  assert.match(tab.text(), /Nothing here yet/)
})

test('a lost connection shows a way to try again and does not take away what is on view', async () => {
  const host = hostWith({ pageAllowed: true })
  host.isDown = true
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  assert.match(tab.text(), /DSH did not answer/)
  host.isDown = false
  host.failures.list = { code: 'store-busy', status: 503 }
  await tab.press('Try again')
  assert.match(tab.text(), /Another change is being saved/)
  delete host.failures.list
  await tab.press('Try again')
  await tab.press('Plan')
  host.isDown = true
  await tab.set({ isRunning: true })
  await tab.set({ isRunning: false })
  assert.ok(tab.frame())
  assert.match(tab.text(), /DSH did not answer/)
  host.isDown = false
  await tab.set({ isRunning: true })
  await tab.set({ isRunning: false })
  assert.doesNotMatch(tab.text(), /DSH did not answer/)
})

test('a full store says so, and a restore that finds no room says so', async () => {
  const host = hostWith({}, { versions: 2 })
  host.totalBytes = host.maxBytes
  const { mountTab } = await start({ host })
  const tab = await mountTab()
  assert.match(tab.text(), /full or nearly full/)
  assert.match(tab.text(), /500 MB of 500 MB used/)
  host.failures.restore = { code: 'store-full', status: 507 }
  await tab.press('Plan')
  await tab.choose(1)
  await tab.press('Restore')
  await tab.press('Restore version 1')
  assert.match(tab.text(), /no more space for pages/)
})

test('the libraries and images of the version on view are named, and no image is shown', async () => {
  const host = hostWith({}, { versions: 2 })
  const hostile = 'logo\u202e<img src=x>'
  Object.assign(host.artifacts.get(ID).versions[1], {
    libraries: [{ name: 'chart', version: '4.6.4' }],
    assets: [{ name: hostile, type: 'png', bytes: 2048 }, { name: 'photo', type: 'jpeg', bytes: 1024 ** 2 }, null, { name: 7 }],
  })
  const { mountTab } = await start({ host })
  const tab = await mountTab({ params: { id: ID } })
  assert.match(tab.text(), /Libraries: chart 4\.6\.4/)
  assert.match(tab.text(), /Images: logo\[U\+202E\]<img src=x> \(2 KB\), photo \(1 MB\)/)
  assert.equal(tab.find('img').length, 0)
  await tab.choose(1)
  assert.doesNotMatch(tab.text(), /Libraries|Images/)
  // A host that says nothing about them.
  for (const version of host.artifacts.get(ID).versions) Object.assign(version, { libraries: undefined, assets: 'x' })
  const other = await mountTab({ params: { id: ID } })
  assert.doesNotMatch(other.text(), /Libraries|Images/)
})

test('the browser part is shown only while its switch is on, with the lists, the last refused addresses and a way to look again', async () => {
  const host = createHost()
  const without = await (await start({ host })).mountTab()
  assert.doesNotMatch(without.text(), /Browser tests/)
  const refused = (n, more) => ({ time: 't', decision: 'refused', host: `h${n}.example`, port: 443, code: 'net-denied', ...more })
  host.setBrowser('checking', { allowedPorts: [5173, 8080], allowedHosts: [{ host: 'a.example', port: 8443 }] })
  const tab = await (await start({ host })).mountTab()
  assert.match(tab.text(), /Browser tests.*being checked.*may open: 5173, 8080.*may open: a\.example:8443/s)
  host.setBrowser('on', { version: 'Chrome 1', decisions: [...Array.from({ length: 12 }, (_, n) => refused(n)), refused(11), refused(3, { port: 80, code: 'net-own-port' }), { ...refused(99), decision: 'allowed' }] })
  await tab.press('Check again')
  assert.match(tab.text(), /Ready\..*Browser: Chrome 1/s)
  // The newest first, each place once, ten at most.
  const places = tab.find('li').map((node) => /^\S+/.exec(tab.find('bdi').map((name) => name.children?.[0] ?? '').find((name) => node.children.some((child) => child.children?.[0] === name)))?.[0])
  assert.deepEqual(places, ['h3.example:80', ...Array.from({ length: 9 }, (_, n) => `h${11 - n}.example:443`)])
  assert.match(tab.text(), /h3\.example:80 \(a port of DSH, never allowed\)/)
})
