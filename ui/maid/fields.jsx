import React, { useState } from 'react'
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives'

const { Button, IconChevronDownOutlineRegular, Input, InlineEditor, Menu } = Primitives

export function TextField({ label, ...input }) {
  return <label className="maid-native-field"><span>{label}</span><Input {...input} /></label>
}

export function EditorField({ label, value, onChange, onSubmit, onCancel }) {
  return <div className="maid-native-field">
    <span>{label}</span>
    {InlineEditor
      ? <InlineEditor label={label} value={value} onChange={onChange} onSave={onSubmit} onCancel={onCancel} />
      : <textarea aria-label={label} value={value} rows={4}
          onChange={event => onChange(event.target.value)}
          onKeyDown={event => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); onSubmit?.() }
            else if (event.key === 'Escape') onCancel?.()
          }} />}
  </div>
}

// Compose the native Menu and Button for a form field with a finite value set.
export function ChoiceField({ label, value, choices, onChange }) {
  const [open, setOpen] = useState(false)
  return <div className="maid-native-field">
    <span>{label}</span>
    <Menu open={open} onClose={() => setOpen(false)} selectedId={value} items={choices}
      onSelect={id => { onChange(id); setOpen(false) }} portal autoFocus
      anchor={<Button variant="outline" aria-label={label} aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen(current => !current)}>
        {choices.find(item => item.id === value)?.label}<IconChevronDownOutlineRegular size={14} />
      </Button>} />
  </div>
}

export function StateMessage({ error, loading, retry }) {
  if (error) return <div className="maid-native-actions">
    <p role="alert">{error}</p>{retry && <Button size="sm" onClick={retry}>重试</Button>}
  </div>
  return loading ? <p role="status">{loading}</p> : null
}
