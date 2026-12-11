import { AVATAR_SIZE_ERROR, MAX_AVATAR_SIZE } from './avatar.js'
import { InputError, required } from './store.js'

export const BASE = '/plugin/maid'
const MAX_BODY = 128 * 1024

async function readBody(req, limit, message) {
  if (Number(req.headers['content-length']) > limit) throw new InputError(message)
  const parts = []
  let size = 0
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length
    if (size > limit) throw new InputError(message)
    parts.push(part)
  }
  return Buffer.concat(parts, size)
}

async function json(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new InputError('请以 JSON 提交请求。')
  }
  const body = await readBody(req, MAX_BODY, '请求内容过长。')
  let value
  try { value = JSON.parse(body.toString('utf8')) }
  catch { throw new InputError('请求内容无法读取。') }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new InputError('请求内容无效。')
  return value
}

/**
 * @param ctx plugin Context.
 * @param runtime Maid runtime services.
 * @param authorize Context allowed to read the nested `connection.authentication`
 *   service. DSH 0.2.3 made `connection.admit()` read that property, so the caller
 *   must hold the `connection.authentication` inject; older DSH builds resolve
 *   `admit()` on any Context, hence the fallback.
 */
export function createRoute(ctx, runtime, authorize, activeVersion, readUpdate) {
  const responseHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'X-DSH-Maid-Version': activeVersion }
  const reply = (res, code, value, extra) => {
    res.writeHead(code, { ...responseHeaders, ...extra, 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(value))
  }
  const { avatar, schedules, memory, persona, profile } = runtime
  const writes = new Map([
    ['conversation', () => runtime.prepareConversation()],
    ['message', body => runtime.submit(body)],
    ['interrupt', () => runtime.interrupt()],
    ['note', body => runtime.note(body.text, required(body.id, '请求 ID', 80))],
    ['task', body => runtime.taskCreate(body, required(body.id, '请求 ID', 80))],
    ['task/reply', body => runtime.taskReply(body.id, body.text)],
    ['task/cancel', body => runtime.taskCancel(body.id)],
    ['persona', body => persona.save(body.text)],
    ['profile', body => profile.saveName(body.name)],
    ['memory', body => memory.save(body, '用户手动记录')],
    ['memory/forget', body => memory.forget(body.id)],
    ['schedule', body => schedules.create(body, required(body.id, '请求 ID', 80))],
    ['schedule/edit', body => schedules.edit(body)],
    ['settings', body => runtime.saveSettings(body)],
  ])

  return async (req, res, peer) => {
    try {
      // DSH 0.2.3 authenticates the route before dispatch and hands the admitted
      // Peer to the handler, so its identity no longer equals the in-process
      // Connection peer. Older builds dispatch without a Peer and rely on admit().
      if (peer === undefined) {
        const connection = authorize().connection
        const admission = connection.admit(req)
        if (admission.rejection !== undefined) return reply(res, admission.rejection, { error: 'DSH 未授权当前浏览器访问。' })
        if (admission.peer !== connection.browserPeer) {
          return reply(res, 403, { error: 'Narwal 仅向本机的 DSH 浏览器界面开放。' })
        }
      }
      const address = req.socket.remoteAddress || ''
      if (address !== '::1' && !/^(?:::ffff:)?127\./i.test(address)) {
        return reply(res, 403, { error: 'Narwal 仅向本机的 DSH 浏览器界面开放。' })
      }
      const url = new URL(req.url, 'http://localhost')
      const path = url.pathname.slice(BASE.length + 1)
      if (req.method === 'GET') {
        if (path === 'attention') return reply(res, 200, runtime.attention())
        if (path === 'notebook') return reply(res, 200, await runtime.notebook())
        if (path === 'project-progress') {
          if (!runtime.projectProgress) return reply(res, 503, { error: '项目进度暂不可用。' })
          return reply(res, 200, runtime.projectProgress.overview())
        }
        if (path === 'state') return reply(res, 200, await runtime.snapshot(url.searchParams.get('before')))
        if (path === 'task') return reply(res, 200, runtime.readTask(url.searchParams.get('id')))
        if (path === 'settings') return reply(res, 200, runtime.settings())
        if (path === 'plugin-update') {
          if (!readUpdate) return reply(res, 503, { error: '版本检查暂不可用。' })
          // Compatibility only: no access to the updater's actions or network client.
          return reply(res, 200, { ...readUpdate(), name: 'narwal-dsh-remote', version: activeVersion,
            locked: true, statusText: '版本检查现由 Narwal 设置管理。' })
        }
        if (path === 'persona') return reply(res, 200, { text: persona.read() })
        if (path === 'profile') return reply(res, 200, profile.read())
        if (path === 'avatar/meta') return reply(res, 200, { version: avatar.read()?.version ?? null })
        if (path === 'avatar') {
          const image = avatar.read()
          if (!image) return reply(res, 404, { error: '尚未设置 Narwal 头像。' })
          res.writeHead(200, { ...responseHeaders, 'Content-Type': image.type, 'Content-Length': image.body.length })
          return res.end(image.body)
        }
        if (path === 'memory') {
          const entries = await memory.search(url.searchParams.get('query') ?? '', 100)
          return reply(res, 200, entries.map(entry => ({ ...entry, fromChat: entry.source.startsWith(runtime.main + '#') })))
        }
        if (path === 'memory/source') return reply(res, 200, await runtime.memorySource(url.searchParams.get('id')))
      }
      if (req.method === 'POST' && path === 'avatar') {
        const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase()
        return reply(res, 200, await avatar.save(await readBody(req, MAX_AVATAR_SIZE, AVATAR_SIZE_ERROR), type))
      }
      if ((req.method === 'DELETE' && path === 'avatar') || (req.method === 'POST' && path === 'avatar/reset')) {
        return reply(res, 200, await avatar.clear())
      }
      if (path === 'plugin-update') {
        return reply(res, 405, { error: '此接口仅供读取，请在 Narwal 设置管理版本检查。' }, { Allow: 'GET' })
      }
      const operation = req.method === 'POST' ? writes.get(path) : undefined
      if (operation) return reply(res, 200, await operation(await json(req)) ?? { ok: true })
      reply(res, 404, { error: '找不到这个 Narwal 接口。' })
    } catch (error) {
      if (error instanceof InputError) return reply(res, 400, { error: error.message })
      ctx.logger?.warn('Narwal 请求失败：' + error.message)
      reply(res, 500, { error: 'Narwal 暂时无法完成操作。请检查 DSH 宿主日志。' })
    }
  }
}
