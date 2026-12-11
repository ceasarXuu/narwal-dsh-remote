import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { InputError, replaceFile } from './store.js'

export const MAX_AVATAR_SIZE = 4 * 1024 * 1024
export const AVATAR_SIZE_ERROR = '头像不能超过 4 MB。'
const FORMAT_ERROR = '请选择 PNG、JPEG、WebP 或 GIF 图片。'
const MAX_COMPANION_AVATAR_SIZE = 256 * 1024
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
const WEBP_CHUNKS = new Set(['VP8 ', 'VP8L', 'VP8X'])

export function avatarType(body) {
  if (body.length >= 33 && body.subarray(0, 8).equals(PNG_SIGNATURE)
    && body.toString('latin1', 12, 16) === 'IHDR') return 'image/png'
  if (body.length > 4 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'image/jpeg'
  if (body.length >= 20 && body.toString('latin1', 0, 4) === 'RIFF' && body.toString('latin1', 8, 12) === 'WEBP'
    && WEBP_CHUNKS.has(body.toString('latin1', 12, 16))) return 'image/webp'
  if (body.length >= 6) {
    const header = body.toString('latin1', 0, 6)
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif'
  }
}

export function parseCompanionAvatar(dataUrl) {
  if (typeof dataUrl !== 'string' || dataUrl.length > Math.ceil(MAX_COMPANION_AVATAR_SIZE / 3) * 4 + 32) {
    throw new InputError('手机头像不能超过 256 KB。')
  }
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl)
  if (!match || match[2].length % 4 !== 0) throw new InputError(FORMAT_ERROR)
  const body = Buffer.from(match[2], 'base64')
  if (body.length > MAX_COMPANION_AVATAR_SIZE) throw new InputError('手机头像不能超过 256 KB。')
  return { body, type: match[1] }
}

function image(body, type) {
  return { body, type, version: createHash('sha256').update(body).digest('hex') }
}

async function load(path) {
  if (process.platform === 'win32' || constants.O_NOFOLLOW === undefined) {
    const linkInfo = await lstat(path).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!linkInfo || linkInfo.isSymbolicLink()) return
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const file = await open(path, flags).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'ELOOP') throw error
  })
  if (!file) return
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > MAX_AVATAR_SIZE) return
    const body = Buffer.alloc(info.size)
    let offset = 0
    while (offset < body.length) {
      const { bytesRead } = await file.read(body, offset, body.length - offset, offset)
      if (bytesRead === 0) return
      offset += bytesRead
    }
    const type = avatarType(body)
    if (type) return image(body, type)
  } finally {
    await file.close()
  }
}

export async function openAvatar(root, onReadError) {
  const path = join(root, 'avatar.image')
  let current = await load(path).catch(error => { onReadError?.(error) })
  let writes = Promise.resolve()

  return {
    read: () => current,
    async save(body, contentType) {
      if (body.length > MAX_AVATAR_SIZE) throw new InputError(AVATAR_SIZE_ERROR)
      const type = avatarType(body)
      if (!type || type !== contentType) throw new InputError(FORMAT_ERROR)
      const next = image(body, type)
      const write = writes.then(async () => {
        if (next.version !== current?.version) {
          await replaceFile(path, body)
          current = next
        }
        return { version: next.version }
      })
      writes = write.catch(() => {})
      return write
    },
    async clear() {
      const write = writes.then(async () => {
        await unlink(path).catch(error => {
          if (error.code !== 'ENOENT') throw error
        })
        current = undefined
        return { version: null }
      })
      writes = write.catch(() => {})
      return write
    },
    settle: () => writes,
  }
}
