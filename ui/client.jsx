import { apply as applyNarwal, inject as narwalServices } from './narwal/client.js'
import { apply as applyMaid, inject as maidServices } from './maid/client.jsx'
import { apply as applyTerminal, inject as terminalServices } from './terminal/client.jsx'

export const inject = [...narwalServices]

export function apply(ctx) {
  applyNarwal(ctx)
  const mountMaid = inner => {
    try { applyMaid(inner) } catch { /* Optional assistant UI degrades cleanly without blocking Narwal settings. */ }
  }
  if (typeof ctx?.inject === 'function') {
    ctx.inject(maidServices, mountMaid)
  } else if (maidServices.every(service => ctx?.[service] !== undefined)) {
    mountMaid(ctx)
  }
  const mountTerminal = inner => {
    try { applyTerminal(inner) } catch { /* Optional remote terminal UI degrades cleanly. */ }
  }
  if (typeof ctx?.inject === 'function') {
    ctx.inject(terminalServices, mountTerminal)
  } else if (terminalServices.every(service => ctx?.[service] !== undefined)) {
    mountTerminal(ctx)
  }
}
