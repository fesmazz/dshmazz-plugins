/**
 * The browser side of DSH for `client.js`: the services it uses, a browser with a fake
 * clock, and the routes of section 5 of page-and-tab.md.
 *
 * It follows `packages/client/locale`, `ui-slots`, `ui-renderer` (`registry.ts`),
 * `ui-sidebar-right` (`service.ts`, `tab-info.ts`, `tab-registry.ts`), `ui-session` and
 * `ui-tool` of DSH 0.2.2-rc.5 and 0.4.0-rc.2, which agree in all that is used here.
 */

import { readFileSync } from 'node:fs'
import { React, findAll, render, textOf } from './client-react.js'

const SOURCE = readFileSync(new URL('../../client.js', import.meta.url), 'utf8')

export const ID = 'abcdefgh234567ab'
export const OTHER_ID = 'zzzzzzzz22222222'

/** Lets every pending promise of the fake routes end. */
export const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((done) => setImmediate(done)) }

function createEvents() {
  const listeners = new Map()
  return {
    addEventListener: (name, run) => listeners.set(name, [...(listeners.get(name) ?? []), run]),
    removeEventListener: (name, run) => listeners.set(name, (listeners.get(name) ?? []).filter((one) => one !== run)),
    fire: (name, event = {}) => { for (const run of listeners.get(name) ?? []) run(event) },
    count: (name) => (listeners.get(name) ?? []).length,
  }
}

function createClock() {
  const timers = new Map()
  let now = 0
  let last = 0
  return {
    setTimeout(run, delay) {
      timers.set(++last, { run, at: now + delay })
      return last
    },
    clearTimeout: (id) => timers.delete(id),
    count: () => timers.size,
    async pass(ms) {
      const end = now + ms
      for (;;) {
        const due = [...timers].filter(([, { at }]) => at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (due === undefined) break
        timers.delete(due[0])
        now = due[1].at
        due[1].run()
        await settle()
      }
      now = end
    },
  }
}

/** Artifacts as the routes give them. Change `items` and raise `revision` as the host would. */
export function createHost({ part = 'on', pageAllowed = false, engine = 'webkit', openWays = [] } = {}) {
  const version = (n, more) => ({ n, bytes: 2048, createdAt: '2027-01-01T10:00:00.000Z', by: 'agent', libraries: [], assets: [], ...more })
  const host = {
    status: { parts: { artifacts: part, browser: 'off', computer: 'off' }, isSwitchedOn: part !== 'off', browser: null, engine, pageAllowed, openWays, warnings: [] },
    revision: 7,
    maxBytes: 500 * 1024 * 1024,
    totalBytes: 4096,
    artifacts: new Map(),
    broken: [],
    here: true,
    sources: {},
    /** Answers that replace the usual one: `{code, status}` for a route. */
    failures: {},
    isDown: false,
    requests: [],
    add(id, { title = 'Plan', versions = 1, here = true, folder = 'project', kind = 'page', updatedAt = '2027-01-01T10:00:00.000Z' } = {}) {
      host.artifacts.set(id, { id, kind, title, folder, here, updatedAt, versions: Array.from({ length: versions }, (_, index) => version(index + 1)) })
      host.revision++
    },
    /** The browser part in a state, with the facts that the host gives then. */
    setBrowser(state, facts = {}) {
      host.status.parts.browser = state
      host.status.browser = { allowedPorts: [], allowedHosts: [], decisions: [], ...facts }
    },
    addVersion(id, more) {
      const { versions } = host.artifacts.get(id)
      versions.push(version(versions.length + 1, more))
      host.revision++
    },
    countOf: (route) => host.requests.filter((request) => request.route === route).length,
  }
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const fail = (code, status = 409) => json({ code, message: `english message of ${code}` }, status)
  const routes = {
    status: () => json(host.status),
    revision: () => json({ revision: host.revision }),
    list: () => json({
      items: [...[...host.artifacts.values()].map(({ createdAt, versions, here, ...rest }) => ({
        ...rest, version: versions.length, versions: versions.length, bytes: versions.at(-1).bytes, here: host.here === null ? null : here,
      })), ...host.broken],
      totalBytes: host.totalBytes, maxBytes: host.maxBytes,
    }),
    meta({ query }) {
      const found = host.artifacts.get(query.id)
      if (found === undefined) return fail('not-found', 404)
      const { here, ...meta } = structuredClone(found)
      return json({ createdAt: '2027-01-01T09:00:00.000Z', ...meta })
    },
    source: ({ query }) => (host.artifacts.has(query.id) ? new Response(host.sources[query.v] ?? `<p>source ${query.v}</p>`) : fail('not-found', 404)),
    restore({ body }) {
      const found = host.artifacts.get(body.id)
      if (found === undefined) return fail('not-found', 404)
      if (found.versions.length !== body.baseVersion) return fail('version-conflict')
      host.addVersion(body.id, { by: 'user', restoredFrom: body.version })
      return json({ id: body.id, version: found.versions.length })
    },
    delete({ body }) {
      if (!host.artifacts.delete(body.id) && !host.broken.some(({ id }) => id === body.id)) return fail('not-found', 404)
      host.broken = host.broken.filter(({ id }) => id !== body.id)
      host.revision++
      return json({ id: body.id })
    },
  }
  host.fetch = async (href, { method = 'GET', headers = {}, body } = {}) => {
    const url = new URL(href)
    const route = url.pathname.split('/').at(-1)
    const request = { route, href, method, headers, query: Object.fromEntries(url.searchParams), body: body === undefined ? undefined : JSON.parse(body) }
    host.requests.push(request)
    if (host.isDown) throw new TypeError('fetch failed')
    const failure = host.failures[route]
    if (failure !== undefined) return fail(failure.code, failure.status)
    const isChange = ['restore', 'delete'].includes(route)
    if (routes[route] === undefined || method !== (isChange ? 'POST' : 'GET')) return new Response('no such route', { status: 404 })
    if (isChange && headers['content-type'] !== 'application/json') return fail('bad-input', 415)
    return routes[route](request)
  }
  return host
}

function createServices(language) {
  const disposers = []
  const dictionaries = new Map()
  const tabs = []
  const slots = []
  const opened = []
  const effect = (start) => {
    const stop = start()
    let isLive = true
    const dispose = () => {
      if (isLive) stop?.()
      isLive = false
    }
    disposers.push(dispose)
    return dispose
  }
  /** The chosen language, then English, then the key itself. */
  const translate = (ns) => (key, values = {}) => {
    const all = dictionaries.get(ns)
    const text = all?.[language]?.[key] ?? all?.en?.[key] ?? key
    return text.replace(/\{(\w+)\}/g, (whole, name) => (Object.hasOwn(values, name) ? String(values[name]) : whole))
  }
  const ctx = {
    effect,
    locale: {
      register(ns, given) {
        if (dictionaries.has(ns)) throw new Error(`locale namespace "${ns}" already registered`)
        dictionaries.set(ns, given)
        return () => dictionaries.delete(ns)
      },
      bind: translate,
    },
    slots: {
      inject: (name, fill) => effect(fill),
      register(options, component) {
        if (!['sidebar.right.pane.tab', 'tool.call.toolview'].includes(options.name)) throw new Error(`slot "${options.name}" is not declared`)
        if (options.key === undefined) throw new Error(`keyed slot "${options.name}" requires options.key`)
        if (slots.some((slot) => slot.name === options.name && slot.key === options.key)) throw new Error(`keyed slot "${options.name}" already has an entry for key "${options.key}"`)
        const slot = { ...options, component }
        slots.push(slot)
        return () => slots.splice(slots.indexOf(slot), 1)
      },
    },
    sidebarRightTabs: {
      register(definition) {
        if (tabs.some(({ kind }) => kind === definition.kind)) throw new Error(`sidebarRight: tab kind "${definition.kind}" is already registered (extension)`)
        tabs.push(definition)
        return () => tabs.splice(tabs.indexOf(definition), 1)
      },
    },
    sidebarRight: {
      hasSession: true,
      openTab(kind, options) {
        if (!ctx.sidebarRight.hasSession) throw new Error('sidebarRight: no Session is on screen')
        opened.push({ kind, ...options })
      },
    },
  }
  return { ctx, dictionaries, tabs, slots, opened, translate, unload() { for (const dispose of disposers.reverse()) dispose() } }
}

/**
 * Load the real `client.js` and start it.
 * @param {{host?: object, language?: string, base?: string, prepare?: Function}} [options]
 *   - `prepare` gets the services before the plugin starts.
 *   - `navigator` without a clipboard is what a browser has without https.
 */
export async function start({ host = createHost(), language = 'en', base = 'https://dsh.example.test/', prepare, navigator = {} } = {}) {
  const clock = createClock()
  const window = createEvents()
  const document = { ...createEvents(), baseURI: base, visibilityState: 'visible' }
  const modules = []
  window.__ModuleLoader__ = { load: (module) => modules.push(module) }
  const names = ['window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'navigator']
  // The file is a browser script, so it runs with the globals of this browser.
  new Function(...names, SOURCE)(window, document, host.fetch, clock.setTimeout, clock.clearTimeout, navigator)
  const [module] = modules
  const plugin = module.factory((name) => {
    if (name !== 'react') throw new Error(`the module table has no "${name}"`)
    return React
  })
  const services = createServices(language)
  prepare?.(services)
  plugin.apply(services.ctx)
  await settle()

  const slotOf = (name) => services.slots.find((slot) => slot.name === name && slot.key !== 'foreign')

  /** One open tab. `signal` is its identity: a second mount with it is the same tab. */
  async function mountTab({ signal = new AbortController().signal, isVisible = true, isRunning = false, params, revision = params === undefined ? 0 : 1, sessionId = 'session-1', inputActions } = {}) {
    const { component, locale } = slotOf('sidebar.right.pane.tab')
    const now = { isVisible, isRunning, navigation: { revision, params, address: 'sidebar://dsh-artifacts' } }
    const element = () => React.createElement(component, {
      t: services.translate(locale), sessionId, inputActions,
      useSession: (select) => select({ running: now.isRunning }),
      useTabInfo: () => ({ tab: { visible: now.isVisible, navigation: now.navigation, signal } }),
    })
    const view = viewOf(render(element()))
    await settle()
    return {
      ...view,
      signal,
      /** A message from the document in the frame, or from another `source`. */
      async say(data, source = view.root.windowIn(view.frame())) {
        window.fire('message', { source, data: structuredClone(data) })
        await settle()
      },
      async set(change) {
        Object.assign(now, change)
        view.root.update(element())
        await settle()
      },
      open(next) { return this.set({ navigation: { ...now.navigation, revision: now.navigation.revision + 1, params: next } }) },
    }
  }

  /** One call in the chat, with the props that DSH gives a tool view. */
  function mountCard(call) {
    const { component, locale } = slotOf('tool.call.toolview')
    const element = (props) => React.createElement(component, { t: services.translate(locale), callId: 'call-1', toolName: 'artifact', ...props })
    const view = viewOf(render(element(call)))
    return { ...view, set: async (next) => { view.root.update(element(next)); await settle() } }
  }
  return { host, clock, window, document, module, plugin, ...services, slotOf, mountTab, mountCard }
}

/** What a user can see and press. */
function viewOf(root) {
  const find = (type, text) => findAll(root.tree(), (node) => node.type === type && (text === undefined || textOf(node) === text))
  return {
    root,
    find,
    text: () => textOf(root.tree()),
    all: (fits) => findAll(root.tree(), fits),
    buttons: () => find('button').map(textOf),
    frame: () => find('iframe')[0],
    has: (type, text) => find(type, text).length > 0,
    /** Presses the one button or link with this text, or the row with this title. */
    async press(text) {
      const isTitle = (node) => findAll(node.children, ({ type }) => type === 'strong').some((title) => textOf(title) === text)
      const found = [...find('button'), ...find('a')].filter((node) => (text instanceof RegExp ? text.test(textOf(node)) : textOf(node) === text || isTitle(node)))
      if (found.length !== 1) throw new Error(`${found.length} buttons fit "${text}": ${find('button').map(textOf).join(' | ')}`)
      if (found[0].props.disabled) throw new Error(`"${text}" is disabled`)
      root.focus(found[0])
      found[0].props.onClick?.({})
      await settle()
    },
    /** Picks a version, or with `place` 1 the version to compare with. */
    async choose(value, place = 0) {
      root.focus(find('select')[place])
      find('select')[place].props.onChange({ target: { value: String(value) } })
      await settle()
    },
  }
}

/** A settled call of the tool, as the chat of DSH keeps it. */
export const resultOf = (meta, more = {}) => ({ phase: 'result', block: { kind: 'tool-result', callId: 'call-1', name: 'artifact', content: [{ type: 'text', text: 'model text' }], isError: false, meta, ...more } })
export const runningCall = { phase: 'start', block: { phase: 'start', callId: 'call-1', name: 'artifact', argsRaw: '{}' } }
