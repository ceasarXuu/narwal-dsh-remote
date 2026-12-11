import React, { useLayoutEffect } from 'react'
import { MaidAvatar } from './avatar.jsx'
import { Profile } from './profile.jsx'
import { Memory } from './settings.jsx'
import { MaidSettings } from './settings-panel.jsx'
import css from './conversation-header.css'

const views = [
  { id: '@ceasarxuu/dsh-maid/profile', order: 1, title: '资料', Panel: Profile },
  { id: '@ceasarxuu/dsh-maid/memory', order: 2, title: '记忆', Panel: Memory },
  { id: '@ceasarxuu/dsh-maid/settings', order: 3, title: '设置', Panel: MaidSettings },
]

export function registerMaidConversationHeader(ctx, useAttention, profile, register) {
  let headers = 0
  let disposeViews

  register('conversation.session.header.actions', { id: 'maid-header', order: -10 }, ({ sessionId }) => {
    const { sessionId: maidSessionId } = useAttention()
    const { name, version } = profile.useProfile()
    const isMaid = Boolean(maidSessionId) && sessionId === maidSessionId
    useLayoutEffect(() => {
      if (!isMaid) return
      // DSH's native view roster is shared within the window.
      if (headers === 0) {
        disposeViews = ctx.slots.inject('conversation.view', () => {
          const form = ctx.configForms?.get?.('narwal-server')
          const disposers = views.map(({ id, order, title, Panel }) => ctx.slots.register({
            name: 'conversation.view', id, order, label: () => title,
          }, ({ sessionId }) => {
            if (sessionId !== useAttention().sessionId) return null
            return <div className="maid-conversation-panel"><Panel {...profile} form={form} locale={ctx.locale} /></div>
          }))
          return () => disposers.forEach(dispose => dispose())
        })
      }
      headers++
      return () => {
        if (--headers === 0) {
          disposeViews?.()
          disposeViews = undefined
        }
      }
    }, [isMaid])
    if (!isMaid) return null
    return <span className="maid-conversation-identity" data-maid-header="">
      <span aria-hidden="true"><MaidAvatar version={version} size={24} /></span>
      <span className="maid-conversation-name" title={name}>{name}</span>
    </span>
  })
  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.textContent = css
    document.head.append(tag)
    return () => tag.remove()
  }, 'maid: conversation header styles')
}
