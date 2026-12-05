import { apply as applyNarwal, inject as narwalServices } from './narwal/client.js'
import { apply as applyMaid, inject as maidServices } from './maid/client.jsx'

export const inject = [...new Set([...narwalServices, ...maidServices])]

export function apply(ctx) {
  applyNarwal(ctx)
  applyMaid(ctx)
}
