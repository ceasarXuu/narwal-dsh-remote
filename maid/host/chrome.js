import { InputError } from './store.js'
const pageId = { type: 'integer', description: 'Page ID returned by maid_chrome_list_pages or maid_chrome_new_page.', required: true }
const uid = { type: 'string', description: 'Element UID from the latest snapshot of this page.', required: true }
const url = { type: 'string', description: 'An HTTP or HTTPS URL.', required: true }
const value = { type: 'string', description: 'The text or option to enter.', required: true }

const browserTools = [
  ['list_pages', 'List open tabs in the user’s Chrome.', {}],
  ['new_page', 'Open a web URL in a new Chrome tab.', { url }],
  ['navigate_page', 'Open a web URL in an existing Chrome tab.', { pageId, url }],
  ['take_snapshot', 'Read the page’s text and controls. Use the returned element UIDs to interact with the page.', { pageId }],
  ['click', 'Click one element from the current page snapshot.', { pageId, uid }],
  ['fill', 'Fill one input or select one option from the current page snapshot.', { pageId, uid, value }],
]

export function registerChromeTools(register, directory, { Client, StdioClientTransport, chromeCli }) {
  const lifetime = new AbortController()
  let connection

  function connect() {
    if (connection) return connection.ready
    const client = new Client({ name: 'dsh-maid', version: '1' })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [chromeCli, '--auto-connect', '--no-usage-statistics', '--no-javascript-evaluation', '--no-file-navigations'],
      env: {
        CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: '1',
        ...(process.env.ELECTRON_RUN_AS_NODE === '1' && { ELECTRON_RUN_AS_NODE: '1' }),
      },
      cwd: directory,
    })
    client.onclose = () => { if (connection?.client === client) connection = undefined }
    const ready = client.connect(transport, { timeout: 10_000 }).then(() => client).catch(async error => {
      if (connection?.client === client) connection = undefined
      await client.close().catch(() => {})
      throw error
    })
    connection = { client, ready }
    return ready
  }

  for (const [name, description, parameters] of browserTools) {
    register('maid_chrome_' + name, description, parameters, async (args, exec) => {
      const signal = exec.signal ? AbortSignal.any([exec.signal, lifetime.signal]) : lifetime.signal
      signal.throwIfAborted()
      if (args.url !== undefined && (!/^https?:\/\//i.test(args.url) || !URL.canParse(args.url))) {
        throw new InputError('Chrome 只接受有效的 HTTP 或 HTTPS 网页地址。')
      }
      const client = await connect()
      signal.throwIfAborted()
      const arguments_ = name === 'navigate_page' ? { ...args, type: 'url' } : args
      const result = await client.callTool({ name, arguments: arguments_ }, { signal, timeout: 60_000 })
      const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      if (result.isError) throw new Error(text || 'Chrome 操作失败。')
      return text
    })
  }

  return async () => {
    lifetime.abort()
    if (!connection) return
    const { client, ready } = connection
    await Promise.allSettled([client.close(), ready])
  }
}
