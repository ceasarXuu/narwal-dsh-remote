import React, { useCallback, useEffect, useRef, useState } from 'react'
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives'

const {
  Button, IconChecklistOutlineRegular, IconClockOutlineRegular, IconEditOutlineRegular,
  IconPlusOutlineRegular, IconSlidersTwoOutlineRegular, Menu, Modal, StateDot, Tag,
} = Primitives
const DisclosureRow = Primitives.DisclosureRow ?? function FallbackDisclosureRow({ title, open, onToggle, collapsedContent, children }) {
  return <details open={open} onToggle={event => { if (event.currentTarget.open !== open) onToggle?.() }}>
    <summary>{title}{!open && collapsedContent}</summary>
    {children}
  </details>
}
import { api, dateTime, statusLabel } from './api.js'
import { ChoiceField, EditorField, StateMessage, TextField } from './fields.jsx'

const later = ['waiting', 'blocked']
const ended = ['completed', 'cancelled']
const scheduleFilters = [{ id: 'current', label: '隐藏已结束' }, { id: 'all', label: '全部安排' }]
const repeatOptions = [{ id: 'once', label: '仅一次' }, { id: 'daily', label: '每天' }, { id: 'weekly', label: '每周' }]
const dayOptions = ['一', '二', '三', '四', '五', '六', '日'].map((day, index) => ({ id: String(index + 1), label: '周' + day }))
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone

function useNotebook() {
  const [model, setModel] = useState(null)
  const [error, setError] = useState('')
  const scope = useRef(null)
  const requests = useRef(0)
  const refresh = useCallback(async () => {
    const signal = scope.current?.signal
    const request = ++requests.current
    try {
      const current = await api('notebook', { signal })
      if (!signal?.aborted && request === requests.current) {
        setModel(current)
        setError('')
      }
    } catch (error) {
      if (!signal?.aborted && request === requests.current) setError(error.message)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    let timer
    async function poll() {
      await refresh()
      if (!controller.signal.aborted) timer = setTimeout(poll, 2400)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [refresh])
  return { model, error, refresh }
}

function statusOf(task) {
  if (task.kind === 'watch' && task.status === 'waiting') return '正在监听会话'
  if (task.kind === 'schedule' && task.status === 'waiting') return '等待下次运行'
  return statusLabel[task.status] ?? task.status
}

function statusIcon(task) {
  if (task.status === 'completed') return 'done'
  if (task.status === 'blocked') return 'error'
  if (task.status === 'waiting' && task.kind === 'task') return 'warning'
  return task.status === 'running' ? 'ongoing' : 'idle'
}

function TaskList({ title, items, open, empty }) {
  if (items.length === 0 && !empty) return null
  return <section className="maid-native-section">
    <h3>{title}</h3>
    {items.length === 0 ? <p className="maid-native-muted">{empty}</p> :
      <ul className="maid-native-list">{items.map(task => <li key={task.id}>
        <Button className="maid-native-row" icon={<StateDot state={statusIcon(task)} />} onClick={() => open(task.id)}>
          <span>{task.title}</span><Tag tone={task.status === 'waiting' && task.kind === 'task' ? 'warning' : 'quiet'}>{statusOf(task)}</Tag>
        </Button>
      </li>)}</ul>}
  </section>
}

export function MaidDock({ openNotebook }) {
  const { model, error, refresh } = useNotebook()
  const [expanded, setExpanded] = useState(null)
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(null)
  const [taskId, setTaskId] = useState(null)
  if (!model && !error) return null
  const notices = model?.notices ?? []
  const interrupted = model?.interruptedInputs ?? []
  const decision = notices.find(notice => notice.kind === 'waiting' && model.tasks.some(task =>
    task.id === notice.taskId && later.includes(task.status)))
  const latest = decision ?? notices[0]
  const open = expanded ?? Boolean(decision || interrupted.length || error)
  if (!latest && interrupted.length === 0 && !error) return null

  async function retry(input) {
    setFailure('')
    setBusy(input.id)
    try {
      await api('message', { body: { id: input.id, text: input.text, mode: input.mode } })
      await refresh()
    } catch (error) { setFailure(error.message) }
    finally { setBusy(null) }
  }

  return <section className="maid-native-dock" aria-label="Narwal 动态">
    <DisclosureRow title="Narwal 动态" icon={<IconChecklistOutlineRegular size={16} />}
      open={open} expandable expandOnRowClick onToggle={() => setExpanded(!open)}
      collapsedContent={decision && <Tag tone="warning">待你处理</Tag>}>
      <div className="maid-native-dock-body">
        <StateMessage error={failure || error} />
        {latest && <div className="maid-native-activity">
          <p>{latest.text}</p><Button size="sm" onClick={() => setTaskId(latest.taskId)}>查看任务</Button>
        </div>}
        {interrupted.map(input => <div className="maid-native-activity" key={input.id}>
          <p><strong>待重新投递</strong> · {input.text}</p>
          <Button size="sm" disabled={busy === input.id} onClick={() => retry(input)}>重试</Button>
        </div>)}
        {notices.length > 1 && <Button size="sm" onClick={openNotebook}>查看全部动态</Button>}
      </div>
    </DisclosureRow>
    {taskId && <TaskDialog model={model} id={taskId} onClose={() => setTaskId(null)} refresh={refresh} />}
  </section>
}

export function Notebook() {
  const { model, error, refresh } = useNotebook()
  const [dialog, setDialog] = useState(null)
  const [scheduleFilter, setScheduleFilter] = useState('current')
  const [filterOpen, setFilterOpen] = useState(false)
  const openTask = id => setDialog({ kind: 'detail', id })
  if (!model) return <div className="maid-native-sheet"><StateMessage error={error} loading="正在读取记事本…" retry={refresh} /></div>
  const tasks = model.tasks.filter(task => task.kind !== 'schedule')
  const waiting = tasks.filter(task => later.includes(task.status) && task.kind !== 'watch')
  const finished = tasks.filter(task => ended.includes(task.status))
  const working = tasks.filter(task => !waiting.includes(task) && !finished.includes(task))
  const selectedSchedule = model.schedules.find(item => item.id === dialog?.id)
  const visibleSchedules = scheduleFilter === 'all' ? model.schedules : model.schedules.filter(item => item.status !== 'ended')

  return <div className="maid-native-sheet">
    <div className="maid-native-actions">
      <Button size="sm" icon={<IconEditOutlineRegular size={16} />} onClick={() => setDialog({ kind: 'note' })}>写笔记</Button>
      <Button size="sm" icon={<IconPlusOutlineRegular size={16} />} onClick={() => setDialog({ kind: 'task' })}>新建任务</Button>
    </div>
    <StateMessage error={error} retry={refresh} />
    <TaskList title="待你处理" items={waiting} open={openTask} />
    <TaskList title="正在跟进" items={working} open={openTask} empty="当前没有正在跟进的任务。" />
    {model.scheduleAvailable && <section className="maid-native-section">
      <div className="maid-native-heading"><h3>定时安排</h3>
        <div className="maid-native-actions">
          <Menu open={filterOpen} onClose={() => setFilterOpen(false)} selectedId={scheduleFilter}
            items={scheduleFilters} onSelect={id => { setScheduleFilter(id); setFilterOpen(false) }} portal autoFocus
            anchor={<Button size="sm" icon={<IconSlidersTwoOutlineRegular size={16} />} aria-haspopup="menu"
              aria-expanded={filterOpen} onClick={() => setFilterOpen(current => !current)}>筛选</Button>} />
          <Button size="sm" icon={<IconPlusOutlineRegular size={16} />} onClick={() => setDialog({ kind: 'schedule' })}>新建</Button>
        </div>
      </div>
      {visibleSchedules.length === 0 && <p className="maid-native-muted">
        {model.schedules.length === 0 ? '还没有定时任务。' : '没有未结束的定时任务。'}
      </p>}
      <ul className="maid-native-list">{visibleSchedules.map(item => <li key={item.id}>
        <Button className="maid-native-row" icon={<IconClockOutlineRegular size={16} />}
          onClick={() => setDialog({ kind: 'schedule', id: item.id })}>
          <span>{item.title}</span><Tag tone="quiet">{item.next ? '下次 ' + dateTime(item.next) : statusLabel[item.status]}</Tag>
        </Button>
        {item.result && <Button size="sm" onClick={() => openTask(item.taskId)}>查看上次结果</Button>}
      </li>)}</ul>
    </section>}
    {model.notes.length > 0 && <section className="maid-native-section"><h3>笔记</h3>
      <ul className="maid-native-list">{model.notes.map(note => <li className="maid-native-note" key={note.id}>
        <p>{note.text}</p><small>{dateTime(note.at)}</small>
      </li>)}</ul>
    </section>}
    <TaskList title="已结束" items={finished} open={openTask} />
    {model.notices.length > 0 && <section className="maid-native-section"><h3>近期动态</h3>
      <ul className="maid-native-list">{model.notices.map(notice => <li className="maid-native-note" key={notice.id}>
        <p>{notice.text}</p>
        <div className="maid-native-heading"><small>{dateTime(notice.at)}</small>
          <Button size="sm" onClick={() => openTask(notice.taskId)}>查看任务</Button></div>
      </li>)}</ul>
    </section>}
    {dialog?.kind === 'detail' && <TaskDialog model={model} id={dialog.id} onClose={() => setDialog(null)} refresh={refresh} />}
    {(dialog?.kind === 'task' || dialog?.kind === 'note') && <NewWork kind={dialog.kind} workspaces={model.workspaces}
      close={() => setDialog(null)} refresh={refresh} />}
    {dialog?.kind === 'schedule' && (!dialog.id || selectedSchedule) && <ScheduleEditor initial={selectedSchedule} close={() => setDialog(null)} refresh={refresh} />}
  </div>
}

function NewWork({ kind, workspaces, close, refresh }) {
  const [title, setTitle] = useState('')
  const [text, setText] = useState('')
  const [workspaceId, setWorkspace] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef(null)
  const isTask = kind === 'task'
  const ready = Boolean(text.trim()) && (!isTask || Boolean(title.trim()))

  async function save() {
    if (!ready || busy) return
    setBusy(true)
    setError('')
    const body = isTask ? { title, goal: text, workspaceId } : { text }
    const serialized = JSON.stringify(body)
    if (request.current?.serialized !== serialized) request.current = { id: crypto.randomUUID(), serialized }
    try {
      await api(kind, { body: { ...body, id: request.current.id } })
      await refresh()
      close()
    } catch (error) { setError(error.message) }
    finally { setBusy(false) }
  }

  return <Modal open title={isTask ? '新建任务' : '写笔记'} closeLabel="关闭" onClose={close}
    footer={<><Button variant="outline" onClick={close}>取消</Button>
      <Button variant="primary" onClick={save} disabled={!ready || busy}>保存</Button></>}>
    <div className="maid-native-form">
      {isTask && <TextField label="任务名称" value={title} maxLength={120} onChange={event => setTitle(event.target.value)} />}
      <EditorField label={isTask ? '目标' : '笔记'} value={text} onChange={value => setText(value.slice(0, 12000))}
        onSubmit={save} onCancel={close} />
      {isTask && workspaces.length > 0 && <ChoiceField label="工作区" value={workspaceId} onChange={setWorkspace}
        choices={[{ id: '', label: '个人事务' }, ...workspaces.map(item => ({ id: item.id, label: item.title }))]} />}
      <StateMessage error={error} />
    </div>
  </Modal>
}

function TaskDialog({ id, model, onClose, refresh }) {
  const [task, setTask] = useState(null)
  const [error, setError] = useState('')
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState(false)
  const item = model?.tasks.find(row => row.id === id)
  useEffect(() => {
    const controller = new AbortController()
    api('task?id=' + encodeURIComponent(id), { signal: controller.signal }).then(setTask).catch(error => {
      if (!controller.signal.aborted) setError(error.message)
    })
    return () => controller.abort()
  }, [id, item?.latest, item?.status])

  async function act(endpoint, body) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await api(endpoint, { body: { id, ...body } })
      setReply('')
      await refresh()
    } catch (error) { setError(error.message) }
    finally { setBusy(false) }
  }

  const continueTask = () => act('task/reply', { text: reply.trim() || '请接着完成这件事。' })
  const followUp = task?.kind === 'task' && later.includes(task.status)
  const stoppable = task && task.kind !== 'schedule' && !ended.includes(task.status)
  return <Modal open title={item?.title || '任务详情'} closeLabel="关闭" onClose={onClose}
    footer={<>
      {stoppable && <Button variant="outline" disabled={busy} onClick={() => act('task/cancel')}>停止跟进</Button>}
      {followUp && <Button variant="primary" disabled={busy} onClick={continueTask}>继续任务</Button>}
    </>}>
    <StateMessage error={error} loading={!task ? '正在读取任务…' : undefined} />
    {task && <div className="maid-native-form">
      <div><Tag tone="neutral">{statusOf(task)}</Tag></div>
      <section><h3>目标</h3><p>{task.goal}</p></section>
      {task.result && <section><h3>结果</h3><p>{task.result}</p></section>}
      {task.history.length > 0 && <section><h3>进展</h3><ol className="maid-native-list">
        {task.history.map(entry => <li className="maid-native-note" key={entry.id}><small>{dateTime(entry.at)}</small><p>{entry.text}</p></li>)}
      </ol></section>}
      {followUp && <EditorField label="补充信息" value={reply} onChange={value => setReply(value.slice(0, 12000))}
        onSubmit={continueTask} onCancel={onClose} />}
    </div>}
  </Modal>
}

function localScheduleFields(value) {
  const local = new Date(value ?? Date.now())
  const pad = number => String(number).padStart(2, '0')
  return {
    date: `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}`,
    time: `${pad(local.getHours())}:${pad(local.getMinutes())}`,
  }
}

// Creating a Maid-owned schedule also provisions a worker Session; native
// DSH edits a schedule after this operation has established its target.
function ScheduleEditor({ initial, close, refresh }) {
  const nativeSchedule = initial?.native === true
  const [title, setTitle] = useState('')
  const [goal, setGoal] = useState('')
  const [repeat, setRepeat] = useState(repeatOptions.some(option => option.id === initial?.repeat) ? initial.repeat : 'weekly')
  const [weekday, selectDay] = useState(String(initial?.weekday ?? 5))
  const [date, setDate] = useState(() => localScheduleFields(initial?.scheduledAt).date)
  const [time, setTime] = useState(() => initial?.repeat === 'once'
    ? localScheduleFields(initial.scheduledAt).time : initial?.time || '09:00')
  const [timeZone, setZone] = useState(initial?.repeat === 'once' ? zone : initial?.timeZone || zone)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const stableId = useRef(null)
  const ready = Boolean(time && timeZone.trim() && (repeat !== 'once' || date) && (initial || (title.trim() && goal.trim())))

  async function save(active) {
    if (busy || (typeof active !== 'boolean' && (nativeSchedule || !ready))) return
    setBusy(true)
    setError('')
    const base = { id: initial?.id ?? (stableId.current ??= crypto.randomUUID()), revision: initial?.revision }
    const body = typeof active === 'boolean' ? { ...base, active } :
      { ...base, title, goal, repeat, time, timeZone, ...(repeat === 'once' ? { date } : { weekday: Number(weekday) }) }
    try {
      await api(initial ? 'schedule/edit' : 'schedule', { body })
      await refresh()
      close()
    } catch (error) { setError(error.message) }
    finally { setBusy(false) }
  }

  return <Modal open title={initial?.title || '新建定时任务'} closeLabel="关闭" onClose={close} footer={<>
    {initial && initial.status !== 'ended' && <Button variant="outline" disabled={busy}
      onClick={() => save(initial.status === 'paused')}>{initial.status === 'paused' ? '恢复任务' : '暂停任务'}</Button>}
    {!nativeSchedule && <Button variant="primary" disabled={!ready || busy} onClick={() => save()}>保存安排</Button>}
  </>}>
    <div className="maid-native-form">
      {initial ? <p>{initial.goal}</p> : <>
        <TextField label="名称" value={title} maxLength={120} onChange={event => setTitle(event.target.value)} />
        <EditorField label="执行内容" value={goal} onChange={value => setGoal(value.slice(0, 12000))}
          onSubmit={() => save()} onCancel={close} />
      </>}
      {nativeSchedule ? <>
        <div className="maid-native-heading">
          {initial.scheduledAt && <p>计划时间 {dateTime(initial.scheduledAt)}</p>}
          <Tag tone="quiet">{statusLabel[initial.status]}</Tag>
        </div>
        <p className="maid-native-muted">可在 DSH 的「自动化任务」中修改执行规则。</p>
      </> : <>
        <ChoiceField label="重复" value={repeat} choices={repeatOptions} onChange={setRepeat} />
        {repeat === 'once' && <TextField label="日期" type="date" value={date} onChange={event => setDate(event.target.value)} />}
        {repeat === 'weekly' && <ChoiceField label="星期" value={weekday} choices={dayOptions} onChange={selectDay} />}
        <TextField label="时间" type="time" value={time} onChange={event => setTime(event.target.value)} />
        <TextField label="时区" value={timeZone} onChange={event => setZone(event.target.value)} maxLength={100} />
      </>}
      <StateMessage error={error} />
    </div>
  </Modal>
}
