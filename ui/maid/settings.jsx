import React, { useEffect, useState } from 'react'
import { Button, IconPlusOutlineRegular, IconSearchOutlineRegular, Input, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { api, dateTime } from './api.js'
import { EditorField, StateMessage, TextField } from './fields.jsx'
import { ProjectProgress } from './project-progress.jsx'

const empty = { topic: '', scope: '', fact: '' }

export function Memory() {
  const [list, setList] = useState(null)
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState(null)
  const [forgetting, setForgetting] = useState(null)
  const [source, setSource] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function find(text, signal) {
    try {
      const result = await api('memory?query=' + encodeURIComponent(text), { signal })
      if (!signal?.aborted) setList(result)
    } catch (error) { if (!signal?.aborted) setError(error.message) }
  }

  useEffect(() => {
    const controller = new AbortController()
    void find('', controller.signal)
    return () => controller.abort()
  }, [])

  async function save() {
    if (busy || !editing.topic.trim() || !editing.fact.trim()) return
    setError('')
    setBusy(true)
    try {
      await api('memory', { body: editing })
      setEditing(null)
      await find(query)
    } catch (error) { setError(error.message) }
    finally { setBusy(false) }
  }

  async function forget() {
    if (busy) return
    setError('')
    setBusy(true)
    try {
      await api('memory/forget', { body: { id: forgetting.id } })
      setForgetting(null)
      if (source?.id === forgetting.id) setSource(null)
      await find(query)
    } catch (error) { setError(error.message) }
    finally { setBusy(false) }
  }

  async function original(entry) {
    if (source?.id === entry.id) {
      setSource(null)
      return
    }
    setError('')
    try {
      const result = await api('memory/source?id=' + encodeURIComponent(entry.id))
      setSource({ id: entry.id, text: result.text })
    } catch (error) { setError(error.message) }
  }

  const edit = entry => { setError(''); setEditing(entry) }
  const change = (key, value) => setEditing(current => ({ ...current, [key]: value }))
  return <section className="maid-native-sheet maid-memory" aria-label="记忆">
    <div className="maid-memory-toolbar">
      <form className="maid-memory-search" role="search" onSubmit={event => { event.preventDefault(); setError(''); void find(query) }}>
        <Input className="maid-memory-query" type="search" aria-label="搜索记忆" placeholder="搜索记忆"
          value={query} maxLength={500} onChange={event => setQuery(event.target.value)} />
        <Button className="maid-memory-search-submit" variant="ghost" size="sm" type="submit"
          aria-label="搜索" icon={<IconSearchOutlineRegular size={16} />} />
      </form>
      <Button className="maid-memory-create" variant="outline" size="sm"
        icon={<IconPlusOutlineRegular size={16} />} onClick={() => edit(empty)}>记录事实</Button>
    </div>
    <ProjectProgress />
    <StateMessage error={!editing && !forgetting ? error : ''} loading={list === null ? '正在读取记忆…' : undefined} />
    {list?.length === 0 && <p className="maid-native-muted">{query ? '没有找到相关事实。' : '还没有记录事实。'}</p>}
    {list?.length > 0 && <ul className="maid-native-list maid-memory-records">
      {list.map(entry => <li className="maid-memory-record" key={entry.id}>
        <div className="maid-memory-record-heading">
          <h3>{entry.topic}</h3>
          <span className="maid-memory-scope"><Tag tone="quiet">{entry.scope}</Tag></span>
        </div>
        <p>{entry.fact}</p>
        <div className="maid-memory-record-footer">
          <small>{entry.fromChat ? '来自对话' : entry.source} · {dateTime(entry.updatedAt)}</small>
          <div className="maid-memory-record-actions">
            {entry.fromChat && <Button variant="ghost" size="sm" onClick={() => original(entry)} aria-expanded={source?.id === entry.id}>
              {source?.id === entry.id ? '收起原话' : '查看原话'}</Button>}
            <Button variant="ghost" size="sm" onClick={() => edit(entry)}>编辑</Button>
            <Button variant="ghost" size="sm" onClick={() => { setError(''); setForgetting(entry) }}>忘掉</Button>
          </div>
        </div>
        {source?.id === entry.id && <blockquote>{source.text}</blockquote>}
      </li>)}
    </ul>}
    {editing && <Modal open title={editing.id ? '编辑事实' : '记录事实'} closeLabel="关闭" onClose={() => setEditing(null)}
      footer={<Button variant="primary" onClick={save} disabled={busy || !editing.topic.trim() || !editing.fact.trim()}>保存事实</Button>}>
      <div className="maid-native-form">
        <TextField label="主题" value={editing.topic} onChange={event => change('topic', event.target.value)} maxLength={120} />
        <TextField label="范围" value={editing.scope} onChange={event => change('scope', event.target.value)} placeholder="全局" maxLength={120} />
        <EditorField label="事实" value={editing.fact} onChange={value => change('fact', value.slice(0, 4000))}
          onSubmit={save} onCancel={() => setEditing(null)} />
        <StateMessage error={error} />
      </div>
    </Modal>}
    {forgetting && <Modal open tone="warning" title="忘记事实" closeLabel="关闭" onClose={() => setForgetting(null)}
      description={'忘掉「' + forgetting.topic + '」里的这条事实？'} footer={<>
        <Button variant="outline" onClick={() => setForgetting(null)}>取消</Button>
        <Button variant="primary" onClick={forget} disabled={busy}>确认忘掉</Button>
      </>}>
      <StateMessage error={error} />
    </Modal>}
  </section>
}
