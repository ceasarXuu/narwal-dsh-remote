import React, { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MaidAvatar } from './avatar.jsx'

const flow = '[data-slot="conversation.chat.flow"]'
const reply = '[data-chat-flow-kind="assistant-step"][data-chat-turn]'
const finished = '[data-chat-flow-kind="turn-process"][data-chat-turn]'
const changeSelector = [flow, reply, finished, '[data-turn-process]'].join(',')

export function ConversationAvatars({ useProfile }) {
  const marker = useRef(null)
  const { version, name } = useProfile()
  const [seats, setSeats] = useState([])

  useLayoutEffect(() => {
    const conversation = marker.current.closest('[data-conversation-session]')
    if (!conversation) return
    conversation.dataset.maidConversation = ''
    let frame
    function sync() {
      frame = undefined
      const turns = new Map()
      for (const row of conversation.querySelectorAll(flow + ' [data-chat-turn][data-chat-flow-kind]')) {
        const id = row.dataset.chatTurn
        if (row.matches(finished) && row.querySelector('[data-turn-process]')) {
          turns.set(id, row)
        } else if (!turns.has(id) && row.matches(reply) && !row.hasAttribute('data-turn-process-hidden')
          && (!row.dataset.chatGroupPart || row.dataset.chatGroupPart === 'response')) {
          turns.set(id, row)
        }
      }
      const next = [...turns.entries()]
      setSeats(previous => previous.length === next.length && previous.every(([id, row], index) =>
        id === next[index][0] && row === next[index][1]) ? previous : next)
    }
    // Slots exist below the native turn header and actions. Attach decoration to its rendered row.
    const observer = new MutationObserver(records => {
      const relevant = records.some(record => record.type === 'attributes'
        || [...record.addedNodes, ...record.removedNodes].some(node =>
          node.nodeType === 1 && (node.matches(changeSelector) || node.querySelector(changeSelector))))
      if (relevant && frame === undefined) frame = requestAnimationFrame(sync)
    })
    observer.observe(conversation, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-chat-turn', 'data-turn-process-hidden', 'data-chat-group-part'],
    })
    sync()
    return () => {
      delete conversation.dataset.maidConversation
      observer.disconnect()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [])

  return <>
    <span ref={marker} hidden />
    {seats.map(([id, row]) => createPortal(
      <span className="maid-turn-avatar" aria-hidden="true"><MaidAvatar name={name} version={version} /></span>, row, id))}
  </>
}
