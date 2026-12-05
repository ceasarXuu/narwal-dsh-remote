import React, { useEffect, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { api } from './api.js'
import { StateMessage } from './fields.jsx'
import css from './settings-panel.css'

/** Maid's own switches; the Host persists them beside the work record. */
export function MaidSettings() {
  const [settings, setSettings] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    api('settings', { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setSettings(value) })
      .catch(cause => { if (!controller.signal.aborted) setError(cause.message) })
    return () => controller.abort()
  }, [])

  async function toggle(key, next) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      setSettings(await api('settings', { body: { [key]: next } }))
    } catch (cause) {
      setError(cause.message)
    } finally {
      setBusy(false)
    }
  }

  const enabled = settings?.sessionMessages !== false
  return <section className="maid-native-sheet maid-native-settings maid-settings" aria-label="设置">
    <style>{css}</style>
    <div className="maid-settings-section">
      <div className="maid-settings-row">
        <div className="maid-settings-copy">
          <h3>Maid 版本</h3>
          <p>{__MAID_VERSION__} · 更新请前往 DSH 设置 → Narwal。</p>
        </div>
      </div>
    </div>
    <div className="maid-settings-section">
      <div className="maid-settings-row">
        <div className="maid-settings-copy">
          <h3>跨会话消息</h3>
          <p>允许 Maid 在你明确要求时，把消息发给其他 DSH 会话。</p>
        </div>
        <Switch checked={enabled} disabled={busy || settings === null} label="跨会话消息"
          onChange={next => void toggle('sessionMessages', next)} />
      </div>
      <StateMessage error={error} loading={settings === null && !error ? '正在读取设置…' : undefined} />
      <p className="maid-settings-hint">
        {enabled
          ? '已开启：Maid 拥有 maid_message_session 工具，可以给别的会话传话。'
          : '已关闭：该工具已从 Maid 的工具列表中移除。'}
      </p>
    </div>
  </section>
}
