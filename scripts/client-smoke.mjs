import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'

const services = ['configForms', 'locale', 'slots']
const viewIds = ['profile', 'memory', 'settings'].map(view => `@ceasarxuu/dsh-maid/${view}`)

/** Run actual factory, apply, and slot callbacks with only browser/service boundaries replaced. */
export async function verifyClient(source, { id, externals, maidVersion }) {
  const loads = [], entries = [], effects = [], calls = [], styles = new Set(), timers = new Set()
  const disposals = []
  const onDispose = fn => { disposals.push(fn) }
  const tag = () => ({ remove() { styles.delete(this) } })
  const react = {
    Component: class {}, Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState: initial => [initial, () => {}],
    useCallback: fn => fn,
    useRef: value => ({ current: value }),
    useEffect: () => {},
    useLayoutEffect: register => { const dispose = register(); if (dispose) onDispose(dispose) },
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  const modules = new Map([
    ['react', react],
    ['react-dom', { createPortal: () => {} }],
    ['@deepseek-ai/dsh-client-ui-primitives', {}],
  ])
  const requireHost = name => {
    assert.ok(externals.includes(name) && modules.has(name), `Unexpected client external: ${name}`)
    calls.push(name)
    return modules.get(name)
  }
  const sessionId = 'maid-test-session'
  const routes = new Map([
    ['/plugin/maid/attention', { sessionId, count: 1 }],
    ['/plugin/maid/profile', { name: 'Maid', version: null }],
    ['/plugin/narwal-terminal/sessions', { terminals: [] }],
  ])
  runInNewContext(source, {
    window: { __ModuleLoader__: { load: mod => loads.push(mod) } }, require: requireHost,
    fetch: async url => {
      assert.ok(routes.has(url), `Unexpected smoke-test route: ${url}`)
      return { ok: true, json: async () => routes.get(url) }
    },
    AbortController, CSS: { escape: value => value },
    navigator: { userAgent: 'Mozilla/5.0', platform: 'MacIntel', language: 'zh-CN', maxTouchPoints: 0 },
    MutationObserver: class { disconnect() {} observe() {} }, queueMicrotask,
    document: { createElement: tag, head: { append: value => styles.add(value) } },
    setTimeout() { const timer = Symbol(); timers.add(timer); return timer },
    clearTimeout: timer => timers.delete(timer),
  }, { filename: 'client.js', timeout: 1000 })
  assert.deepEqual(calls, [], 'loading the module must not execute the lazy factory')
  assert.deepEqual(loads.map(mod => mod.id), [id], 'exactly one module uses the package id')

  let executions = 0
  const [exports] = loads.map(mod => { executions++; return mod.factory(requireHost) })
  assert.equal(executions, 1)
  assert.deepEqual([...new Set(calls)].sort(), [...externals].sort())
  assert.deepEqual(Array.from(exports.inject).sort(), services)

  const slot = (name, key) => {
    const matches = entries.filter(entry => entry.name === name && (entry.id ?? entry.key) === key)
    assert.equal(matches.length, 1, `${name}:${key} must register exactly once`)
    return matches[0].component
  }
  const subscribe = () => () => {}
  try {
    exports.apply({
      effect(register) { const dispose = register(); if (dispose) effects.push(dispose) },
      inject(_deps, register) { const dispose = register(this); if (dispose) effects.push(dispose); return dispose },
      configForms: { get: () => undefined },
      locale: { register: () => () => {} },
      slots: {
        entries: () => [], subscribe,
        inject: (_name, register) => register(),
        register(spec, component) {
          assert.equal(typeof component, 'function')
          const entry = { ...spec, component }
          entries.push(entry)
          return () => entries.splice(entries.indexOf(entry), 1)
        },
      },
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: {
        mounted: { getSnapshot: () => undefined, subscribe },
        openTabs: { getSnapshot: () => [], subscribe },
      },
      layout: {
        panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe },
        selectPanel: () => {},
      },
      workspaces: {
        list: { getSnapshot: () => ({ items: [] }), subscribe },
      },
      contextMenus: {
        register: () => () => {},
      },
      uiConversation: { views: { register: () => () => {} } },
    })
    await new Promise(resolve => setImmediate(resolve))
    slot('settings.section', 'narwal')
    slot('settings.section.icon', 'narwal')
    slot('main', 'maid')
    slot('main', 'narwal-remote-terminal')
    slot('contextMenu.icon', 'narwal.terminal')
    assert.ok(!entries.some(entry => entry.name === 'sidebar.panellist' && entry.id === 'narwal-remote-terminal'),
      'remote terminal must not register a standalone sidebar.panellist entry')
    const sidebarEntry = entries.find(entry => entry.name === 'sidebar.panellist' && entry.id === 'maid')
    assert.ok(sidebarEntry, 'sidebar.panellist:maid must register')
    assert.equal(sidebarEntry.label(), 'Maid', 'sidebar entry label must sync with bot profile name')
    const sidebarNode = sidebarEntry.component()
    assert.ok(sidebarNode, 'sidebar entry must render')
    slot('sidebar.right.pane.tab', '@ceasarxuu/dsh-maid/notebook')
    slot('conversation.session.header.actions', 'maid-header')({ sessionId })
    for (const viewId of viewIds) slot('conversation.view', viewId)

    const panel = slot('conversation.view', viewIds[2])({ sessionId }).props.children[0]
    const settings = panel.type(panel.props)
    assert.match(JSON.stringify(settings), new RegExp(maidVersion.replaceAll('.', '\\.')))
  } finally {
    for (const dispose of disposals.reverse()) dispose()
    for (const dispose of effects.reverse()) dispose()
  }
  assert.equal(entries.length, 0, 'slot entries are disposed')
  assert.equal(timers.size, 0, 'poll timers are disposed')
  assert.equal(styles.size, 0, 'styles are disposed')
}
