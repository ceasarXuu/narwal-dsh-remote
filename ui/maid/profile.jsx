import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Button, IconPlusOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { api } from './api.js'
import { MaidAvatar } from './avatar.jsx'
import { EditorField, StateMessage, TextField } from './fields.jsx'
import css from './profile.css'

const avatarTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
const maxAvatarSize = 4 * 1024 * 1024
const maxNameLength = 80
const maxPersonaLength = 4000
const savedStatus = { text: '已保存' }
let nameWrites = Promise.resolve()
let personaWrites = Promise.resolve()

function NameEditor({ name, updateName }) {
  const [draft, setDraft] = useState(null)
  const [status, setStatus] = useState({})
  const edit = useRef({ draft: null, pending: null, mounted: false })
  const update = useRef(updateName)
  update.current = updateName

  const save = useCallback(() => {
    const current = edit.current
    const editing = current.draft
    if (editing === null || current.pending?.draft === editing) return
    const value = editing.trim()
    if (!value) {
      if (current.mounted) setStatus({ error: '名字不能为空。' })
      return
    }
    const request = { draft: editing }
    current.pending = request
    if (current.mounted) setStatus({ text: '正在保存名字…' })
    // Finish writes in order when the sidebar closes and reopens during a save.
    const write = nameWrites.then(() => update.current(value))
    nameWrites = write.catch(() => {})
    void write.then(() => {
      if (current.pending !== request) return
      current.pending = null
      if (current.draft !== request.draft) return
      current.draft = null
      if (current.mounted) {
        setDraft(null)
        setStatus({ text: '名字已保存' })
      }
    }, error => {
      if (current.pending !== request) return
      current.pending = null
      if (current.mounted && current.draft === request.draft) {
        setStatus({ error: error.message, retry: save })
      }
    })
  }, [])

  useEffect(() => {
    const current = edit.current
    current.mounted = true
    return () => {
      current.mounted = false
      save()
    }
  }, [save])

  return <div className="maid-profile-section maid-profile-name">
    <TextField label="名字" type="text" value={draft ?? name} maxLength={maxNameLength}
      onChange={event => {
        const value = event.target.value
        edit.current.draft = value
        setDraft(value)
        setStatus({})
      }}
      onBlur={save}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
        event.preventDefault()
        save()
      }} />
    <StateMessage error={status.error} retry={status.retry} />
    {status.text && <p className="maid-profile-status" role="status">{status.text}</p>}
  </div>
}

function PersonaEditor() {
  const [draft, setDraft] = useState(null)
  const [status, setStatus] = useState({})
  const [attempt, setAttempt] = useState(0)
  const editor = useRef(null)
  const edit = useRef({ draft: null, saved: null, pending: null, revision: 0, timer: undefined, mounted: false })

  const save = useCallback((reset = false) => {
    const current = edit.current
    clearTimeout(current.timer)
    const value = reset ? '' : current.draft?.trim()
    const pending = current.pending
    if (!reset && !value) return
    if (!reset && pending?.value === '' && pending.revision === current.revision) return
    if (pending?.value === value) {
      if (reset) pending.revision = current.revision
      if (current.mounted) setStatus({ text: '正在保存…' })
      return
    }
    if (!reset && !pending && value === current.saved) return

    const request = { value, revision: current.revision }
    current.pending = request
    if (current.mounted) setStatus({ text: '正在保存…' })
    // A newly opened panel must read after the previous panel's final write.
    const write = personaWrites.then(() => api('persona', { body: { text: value } }))
    personaWrites = write.catch(() => {})
    void write.then(saved => {
      current.saved = saved.trim()
      if (current.pending !== request) return
      current.pending = null
      if (reset && current.revision === request.revision) {
        current.draft = saved
        if (current.mounted) {
          setDraft(saved)
          setStatus({ text: '已恢复默认' })
        }
      } else if (current.mounted && current.draft?.trim() === current.saved) {
        setStatus(savedStatus)
      }
    }, error => {
      if (current.pending !== request) return
      current.pending = null
      const applies = reset ? current.revision === request.revision : current.draft?.trim() === value
      if (current.mounted && applies) setStatus({ error: error.message, retry: () => save(reset) })
    })
  }, [])

  useEffect(() => {
    const current = edit.current
    current.mounted = true
    const controller = new AbortController()
    setStatus({})
    void personaWrites.then(() => {
      controller.signal.throwIfAborted()
      return api('persona', { signal: controller.signal })
    }).then(({ text }) => {
      if (controller.signal.aborted) return
      current.draft = text
      current.saved = text.trim()
      setDraft(text)
    }).catch(error => {
      if (!controller.signal.aborted) {
        setStatus({ error: error.message, retry: () => setAttempt(value => value + 1) })
      }
    })
    return () => {
      current.mounted = false
      controller.abort()
      save()
    }
  }, [attempt, save])

  function change(value) {
    const current = edit.current
    clearTimeout(current.timer)
    const next = value.slice(0, maxPersonaLength)
    current.draft = next
    current.revision++
    setDraft(next)
    if (!next.trim()) {
      setStatus({ text: '性格不能为空。' })
      return
    }
    if (!current.pending && next.trim() === current.saved) {
      setStatus({})
      return
    }
    setStatus({ text: '等待保存…' })
    current.timer = setTimeout(save, 500)
  }

  return <div className="maid-profile-section">
    <div className="maid-profile-heading">
      <h3>性格</h3>
      {draft !== null && <Button size="sm" onClick={() => save(true)}>恢复默认</Button>}
    </div>
    {draft !== null && <div className="maid-profile-editor" ref={editor} onBlur={() => save()}>
      <EditorField label="说话和做事的风格" value={draft} onChange={change}
        onSubmit={() => save()} onCancel={() => editor.current?.querySelector('textarea')?.blur()} />
    </div>}
    <StateMessage error={status.error} retry={status.retry} loading={draft === null ? '正在读取性格设置…' : undefined} />
    {status.text && <p className="maid-profile-status" role="status">{status.text}</p>}
  </div>
}

export function Profile({ useProfile, updateName, uploadAvatar, resetAvatar }) {
  const { name, version } = useProfile()
  const input = useRef(null)
  const [upload, setUpload] = useState({})

  async function chooseAvatar(event) {
    const file = event.target.files[0]
    event.target.value = ''
    if (!file || upload.busy) return
    if (!avatarTypes.includes(file.type)) {
      setUpload({ error: '请选择 PNG、JPEG、WebP 或 GIF 图片。' })
      return
    }
    if (file.size > maxAvatarSize) {
      setUpload({ error: '头像大小不能超过 4 MB。' })
      return
    }
    if (!file.size) {
      setUpload({ error: '请选择一张有效的图片。' })
      return
    }
    setUpload({ busy: true })
    try {
      await uploadAvatar(file)
      setUpload({ text: '头像已更新' })
    } catch (error) {
      setUpload({ error: error.message })
    }
  }

  async function handleResetAvatar() {
    if (!version || upload.busy || typeof resetAvatar !== 'function') return
    setUpload({ busy: true, message: '正在恢复默认头像…' })
    try {
      await resetAvatar()
      setUpload({ text: '已恢复默认头像' })
    } catch (error) {
      setUpload({ error: error.message })
    }
  }

  return <section className="maid-native-sheet maid-native-settings maid-profile">
    <style>{css}</style>
    <div className="maid-profile-section">
      <h3>头像</h3>
      <div className="maid-profile-avatar">
        <MaidAvatar name={name} version={version} size={48} />
        <Button size="sm" variant="outline" icon={<IconPlusOutlineRegular size={14} />} disabled={upload.busy}
          onClick={() => input.current?.click()}>
          {version ? '更换头像' : '上传头像'}
        </Button>
        {version && <Button size="sm" variant="ghost" disabled={upload.busy}
          onClick={handleResetAvatar}>
          恢复默认
        </Button>}
        <input ref={input} type="file" accept={avatarTypes.join(',')} onChange={chooseAvatar} hidden />
      </div>
      <StateMessage error={upload.error} loading={upload.busy ? (upload.message || '正在上传头像…') : undefined} />
      {upload.text && <p className="maid-profile-status" role="status">{upload.text}</p>}
    </div>
    <NameEditor name={name} updateName={updateName} />
    <PersonaEditor />
  </section>
}
