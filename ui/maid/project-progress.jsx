import React, { useEffect, useState } from 'react'
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives'

const { IconChevronRightOutlineRegular } = Primitives
const DisclosureRow = Primitives.DisclosureRow ?? function FallbackDisclosureRow({ className, title, open, onToggle, children }) {
  return <details className={className} open={open} onToggle={event => { if (event.currentTarget.open !== open) onToggle?.() }}>
    <summary>{title}</summary>
    {children}
  </details>
}
import { api, dateTime, statusLabel } from './api.js'
import { StateMessage } from './fields.jsx'

const labels = { status: '当前状态', completed: '已完成', blocker: '阻塞', nextStep: '下一步' }

function stateLabel(value) {
  const code = value.split(' · ', 1)[0]
  return statusLabel[code] ? statusLabel[code] + value.slice(code.length) : value
}

function provenance(ref) {
  const event = /^(?:session:.*:|session-[\w-]+#)(\d+)$/.exec(ref)
  if (event) return 'DSH 会话记录 #' + event[1]
  const commit = /^Git ([a-f0-9]{40,64})$/.exec(ref)
  if (commit) return 'Git ' + commit[1].slice(0, 12)
  return ref.startsWith('task:') ? 'Narwal 任务' : ref
}

function Record({ record }) {
  const sources = record.sources ?? []
  return <li className="maid-native-note">
    <div className="maid-native-heading">
      <strong>{record.title}</strong><small>{dateTime(record.updatedAt)}</small>
    </div>
    <ul className="maid-native-list">
      {Object.entries(labels).filter(([field]) => record[field]).map(([field, label]) => (
        <li key={field}><strong>{label}</strong>{'　'}<span>{field === 'status' ? stateLabel(record[field]) : record[field]}</span></li>
      ))}
    </ul>
    {record.facts?.length > 0 && <ul className="maid-native-list" aria-label="项目事实">
      {record.facts.map(fact => <li key={fact.key}>
        <span>{fact.text}</span>{fact.source && <small title={fact.source}>{' · ' + provenance(fact.source)}</small>}
      </li>)}
    </ul>}
    {sources.length > 0 && <small title={sources.join('\n')}>
      {provenance(sources[0])}{sources.length > 1 && ' 等 ' + sources.length + ' 条证据'}
    </small>}
  </li>
}

function Project({ project }) {
  const [open, setOpen] = useState(false)
  if (project.records.length === 0) return <li className="maid-native-heading maid-memory-project-empty">
    <span>{project.title}</span><small className="maid-native-muted">尚无进度</small>
  </li>
  return <li>
    <DisclosureRow titleClassName="maid-memory-project-title" title={project.title} open={open} expandable expandOnRowClick onToggle={() => setOpen(!open)}>
      <ul className="maid-native-list maid-native-dock-body">
        {project.records.map(record => <Record key={record.id} record={record} />)}
      </ul>
    </DisclosureRow>
  </li>
}

function Overview() {
  const [snapshot, setSnapshot] = useState(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    api('project-progress', { signal: controller.signal }).then(projects => {
      if (!controller.signal.aborted) setSnapshot({ projects })
    }).catch(error => {
      if (!controller.signal.aborted) setSnapshot({ error: error.message })
    })
    return () => controller.abort()
  }, [attempt])
  if (!snapshot?.projects) return <StateMessage error={snapshot?.error} loading="正在读取项目进度…"
    retry={() => { setSnapshot(null); setAttempt(value => value + 1) }} />
  if (!snapshot.projects.length) return <p className="maid-native-muted">还没有项目进度。</p>
  return <ul className="maid-native-list maid-memory-projects">
    {snapshot.projects.map(project => <Project key={project.id} project={project} />)}
  </ul>
}

export function ProjectProgress() {
  const [open, setOpen] = useState(false)
  return <DisclosureRow className="maid-memory-progress" title="项目进度" open={open} expandable expandOnRowClick
    icon={<IconChevronRightOutlineRegular size={14} />} previewChevron={false} onToggle={() => setOpen(!open)}>
    {open && <Overview />}
  </DisclosureRow>
}
