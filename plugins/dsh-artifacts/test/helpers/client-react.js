/**
 * A small stand-in for React: what `client.js` uses, and nothing more.
 *
 * It renders to plain objects `{type, props, children}`. Like React it keeps the state of
 * a component by its place and key, unmounts what is gone, and runs effects after the
 * whole tree is drawn. It is stricter in one way: an unknown hook does not exist.
 */

const Fragment = Symbol('Fragment')
let current

function createElement(type, props, ...children) {
  const { key, ref, ...rest } = props ?? {}
  if (children.length > 0) rest.children = children.length === 1 ? children[0] : children
  return { isElement: true, type, key: key ?? null, ref, props: rest }
}

function hook(make) {
  const { fiber } = current
  const index = current.index++
  if (fiber.hooks.length <= index) fiber.hooks.push(make(fiber))
  return fiber.hooks[index]
}

const isSame = (a, b) => a !== undefined && b !== undefined && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))

export const React = {
  createElement,
  Fragment,
  useRef: (initial) => hook(() => ({ current: initial })),
  useState(initial) {
    const slot = hook((fiber) => {
      const own = { value: initial }
      own.set = (next) => {
        const value = typeof next === 'function' ? next(own.value) : next
        if (Object.is(value, own.value)) return
        own.value = value
        fiber.root.schedule()
      }
      return own
    })
    return [slot.value, slot.set]
  },
  useEffect(run, deps) {
    const slot = hook(() => ({ isEffect: true }))
    slot.isDue = !isSame(slot.deps, deps)
    slot.run = run
    slot.deps = deps
  },
  useSyncExternalStore(subscribe, getSnapshot) {
    const slot = hook((fiber) => ({ isStore: true, root: fiber.root }))
    if (slot.subscribe !== subscribe) {
      slot.stop?.()
      slot.subscribe = subscribe
      slot.stop = subscribe(() => slot.root.schedule())
    }
    return getSnapshot()
  },
}

/** Text of a drawn node with everything in it. */
export function textOf(node) {
  if (typeof node === 'string') return node
  return (Array.isArray(node) ? node : node.children).map(textOf).join('')
}

/** Every drawn element that fits, from the top. */
export function findAll(node, fits) {
  if (typeof node === 'string') return []
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, fits))
  return [...(fits(node) ? [node] : []), ...findAll(node.children, fits)]
}

/**
 * Draw `element` and keep it up to date.
 * @returns {{tree: Function, update: Function, unmount: Function, focused: Function, focus: Function, windowIn: Function}}
 *   `tree` gives the drawn nodes; `focus(node)` is what a press does; `focused` gives the
 *   element with the focus, and nothing when that one is no longer drawn, as in a browser.
 */
export function render(element) {
  let fibers = new Map()
  let tree = []
  let isDrawing = false
  let isDue = false
  let isMounted = true
  let focused
  let refs = new Map()
  /** The window inside each frame on the screen. A frame that comes again gets a new one. */
  const windows = new Map()
  const order = []

  function draw(node, place, seen) {
    if (node === null || node === undefined || typeof node === 'boolean') return []
    if (Array.isArray(node)) return node.flatMap((child, index) => draw(child, `${place}/${child?.key ?? index}`, seen))
    if (!node.isElement) {
      if (typeof node === 'object' || typeof node === 'function') throw new TypeError('Objects are not valid as a React child')
      return [String(node)]
    }
    const { type, props } = node
    if (type === undefined) throw new TypeError('Element type is invalid')
    const here = `${place}<${node.key ?? ''}>`
    if (type === Fragment) return draw(props.children, `${here}F`, seen)
    if (typeof type === 'function') {
      const old = fibers.get(here)
      const fiber = old?.type === type ? old : { type, hooks: [], root }
      if (old !== undefined && old !== fiber) end(old)
      seen.set(here, fiber)
      fibers.set(here, fiber)
      order.push(fiber)
      const before = current
      current = { fiber, index: 0 }
      let result
      try {
        result = type(props)
      } finally {
        current = before
      }
      return draw(result, `${here}C`, seen)
    }
    const { children, ...attributes } = props
    const drawn = { type, key: node.key, place: `${here}${type}`, props: attributes, children: draw(children, `${here}${type}`, seen) }
    if (node.ref) seen.refs.set(node.ref, { focus() { focused = drawn.place }, ...(type === 'iframe' && { contentWindow: windowOf(drawn.place) }) })
    return [drawn]
  }

  function windowOf(place) {
    if (!windows.has(place)) windows.set(place, { place })
    return windows.get(place)
  }

  function end(fiber) {
    for (const slot of fiber.hooks) {
      if (slot.isEffect) slot.clean?.()
      if (slot.isStore) slot.stop?.()
    }
  }

  function work() {
    if (isDrawing || !isMounted) return
    isDrawing = true
    for (let round = 0; isDue; round++) {
      if (round > 50) throw new Error('the component draws itself again and again')
      isDue = false
      order.length = 0
      const seen = Object.assign(new Map(), { refs: new Map() })
      tree = draw(element, '', seen)
      const gone = [...fibers].filter(([place]) => !seen.has(place)).map(([, fiber]) => fiber)
      fibers = seen
      gone.forEach(end)
      const frames = new Set(findAll(tree, ({ type }) => type === 'iframe').map(({ place }) => place))
      for (const place of windows.keys()) if (!frames.has(place)) windows.delete(place)
      for (const ref of refs.keys()) ref.current = null
      refs = seen.refs
      for (const [ref, element] of refs) ref.current = element
      if (findAll(tree, ({ place }) => place === focused).length === 0) focused = undefined
      const due = order.flatMap((fiber) => fiber.hooks.filter((slot) => slot.isEffect && slot.isDue))
      for (const slot of due) {
        slot.clean?.()
        slot.clean = undefined
      }
      for (const slot of due) {
        slot.isDue = false
        const clean = slot.run()
        slot.clean = typeof clean === 'function' ? clean : undefined
      }
    }
    isDrawing = false
  }

  const root = {
    schedule() {
      isDue = true
      work()
    },
  }
  root.schedule()
  return {
    tree: () => tree,
    windowIn: ({ place }) => windows.get(place),
    focused: () => findAll(tree, ({ place }) => place === focused)[0],
    focus: ({ place }) => { focused = place },
    update(next) {
      element = next
      root.schedule()
    },
    unmount() {
      isMounted = false
      for (const fiber of fibers.values()) end(fiber)
      fibers = new Map()
      tree = []
    },
  }
}
