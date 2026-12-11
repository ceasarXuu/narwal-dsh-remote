/**
 * Call a Maid route.
 *
 * A non-2xx answer still carries a JSON `error` from the Host, and that text is more
 * useful than a generic message, so it is surfaced. The snapshot itself is returned as
 * is: callers decide whether the body is a state document or an error.
 */
export async function api(endpoint, options = {}) {
  const { body, signal } = options
  const response = await fetch('/plugin/maid/' + endpoint, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    headers: body === undefined ? { Accept: 'application/json' } : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store', signal,
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error((payload && typeof payload.error === 'string' && payload.error) || 'Narwal 暂时无法连接到 DSH。')
  }
  if (payload === null) throw new Error('Narwal 返回了无法读取的响应。')
  return payload
}

export function dateTime(value) {
  if (!value) return ''
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

export const statusLabel = {
  queued: '排队中', running: '正在执行', waiting: '等你决定', blocked: '待接续',
  completed: '已完成', cancelled: '已停止', active: '已启用', paused: '已暂停', ended: '已结束',
}
