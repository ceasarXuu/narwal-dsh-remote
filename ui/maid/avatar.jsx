import React, { useState, useSyncExternalStore } from 'react'
import { api } from './api.js'
import defaultAvatar from './assets/narwal-avatar.png'

const defaultProfile = { name: 'Maid', version: null }

export function MaidAvatar({ name = defaultProfile.name, version, size = 28 }) {
  const [failed, setFailed] = useState(null)
  const custom = version && failed !== version
  const source = custom ? '/plugin/maid/avatar?v=' + encodeURIComponent(version) : defaultAvatar
  return <span className="maid-avatar" role="img" aria-label={name + ' 头像'} style={{ '--maid-avatar-size': size + 'px' }}>
    <img alt="" src={source} onError={custom ? () => setFailed(version) : undefined} />
  </span>
}

export function observeMaidProfile(ctx) {
  const listeners = new Set()
  let current = defaultProfile
  let revision = 0
  function publish(next) {
    if (next.name === current.name && next.version === current.version) return
    current = next
    for (const notify of listeners) notify()
  }

  ctx.effect(() => {
    const controller = new AbortController()
    let timer
    async function poll() {
      const observed = revision
      try {
        const next = await api('profile', { signal: controller.signal })
        if (!controller.signal.aborted && observed === revision) publish(next)
      } catch {
        // Keep the last profile while the Host reconnects.
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, 'maid: profile')

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  return {
    useProfile: () => useSyncExternalStore(subscribe, () => current),
    async updateName(name) {
      const { name: saved } = await api('profile', { body: { name } })
      revision++
      publish({ ...current, name: saved })
      return saved
    },
    async uploadAvatar(file) {
      const response = await fetch('/plugin/maid/avatar', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': file.type },
        body: file,
      })
      const result = await response.json().catch(() => null)
      if (!response.ok || !result?.version) throw new Error(result?.error || '头像暂时无法保存，请重试。')
      revision++
      publish({ ...current, version: result.version })
      return result.version
    },
  }
}
