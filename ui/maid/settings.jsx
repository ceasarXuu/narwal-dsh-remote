import React, { useEffect, useState } from 'react'
import { Button, IconPlusOutlineRegular, IconSearchOutlineRegular, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { api, dateTime } from './api.js'
import { EditorField, StateMessage } from './fields.jsx'
import { ProjectProgress } from './project-progress.jsx'

const empty = { fact: '' }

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
    if (busy || !editing.fact.trim()) return
    setError('')
    setBusy(true)
    try {
      await api('memory', { body: { ...(editing.id ? { id: editing.id } : {}), fact: editing.fact } })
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
        icon={<IconPlusOutlineRegular size={16} />} onClick={() => edit(empty)}>添加记忆</Button>
    </div>
    <ProjectProgress />
    <StateMessage error={!editing && !forgetting ? error : ''} loading={list === null ? '正在读取记忆…' : undefined} />
    {list?.length === 0 && <p className="maid-native-muted">{query ? '没有找到相关记忆。' : '还没有记忆。'}</p>}
    {list?.length > 0 && <ul className="maid-native-list maid-memory-records">
      {list.map(entry => <li className="maid-memory-record" key={entry.id}>
        <p className="maid-memory-text">{entry.fact}</p>
        <div className="maid-memory-record-footer">
          <small>{entry.fromChat ? '来自对话' : entry.source} · {dateTime(entry.updatedAt)}</small>
          <div className="maid-memory-record-actions">
            {entry.fromChat && <Button variant="ghost" size="sm" onClick={() => original(entry)} aria-expanded={source?.id === entry.id}>
              {source?.id === entry.id ? '收起原话' : '查看原话'}</Button>}
            <Button variant="ghost" size="sm" onClick={() => edit(entry)}>编辑</Button>
            <Button variant="ghost" size="sm" onClick={() => { setError(''); setForgetting(entry) }}>删除</Button>
          </div>
        </div>
        {source?.id === entry.id && <blockquote>{source.text}</blockquote>}
      </li>)}
    </ul>}
    {editing && <Modal open title={editing.id ? '编辑记忆' : '添加记忆'} closeLabel="关闭" onClose={() => setEditing(null)}
      footer={<Button variant="primary" onClick={save} disabled={busy || !editing.fact.trim()}>保存</Button>}>
      <div className="maid-native-form">
        <EditorField label="记忆内容" value={editing.fact} onChange={value => change('fact', value.slice(0, 4000))}
          onSubmit={save} onCancel={() => setEditing(null)} />
        <StateMessage error={error} />
      </div>
    </Modal>}
    {forgetting && <Modal open tone="warning" title="删除记忆" closeLabel="关闭" onClose={() => setForgetting(null)}
      description={'删除这条记忆？\n' + forgetting.fact.slice(0, 60) + (forgetting.fact.length > 60 ? '…' : '')} footer={<>
        <Button variant="outline" onClick={() => setForgetting(null)}>取消</Button>
        <Button variant="primary" onClick={forget} disabled={busy}>确认删除</Button>
      </>}>
      <StateMessage error={error} />
    </Modal>}
  </section>
}
