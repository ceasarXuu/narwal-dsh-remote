import { join } from 'node:path'
import { AVATAR_SIZE_ERROR, MAX_AVATAR_SIZE, avatarType } from './avatar.js'
import { InputError, replaceFile, required, storedText } from './store.js'

const defaultName = 'Narwal'

function displayName(value) {
  const name = required(value, '名字', 80)
  if (/[\p{Cc}\u2028\u2029]/u.test(name)) throw new InputError('名字请填写一行文字。')
  return name
}

export async function openProfile(root, avatar, onReadError) {
  const path = join(root, 'name.txt')
  let name = await storedText(path, 'utf8').then(value => value === undefined ? defaultName : displayName(value.trim()))
    .catch(error => { onReadError?.(error); return defaultName })
  let writes = Promise.resolve()

  function read() {
    return { name, version: avatar.read()?.version ?? null }
  }

  return {
    read,
    async saveName(value) {
      const next = displayName(value)
      const write = writes.then(async () => {
        if (next !== name) {
          await replaceFile(path, next + '\n')
          name = next
        }
        return read()
      })
      writes = write.catch(() => {})
      return write
    },
    async saveAvatarFile(fs, path, { cwd, signal }) {
      if (typeof path !== 'string' || !path.trim()) throw new InputError('请指定头像图片路径。')
      if (!fs) throw new InputError('当前会话无法读取头像文件。')
      const target = await fs.resolve(path, { cwd, signal })
      const info = await fs.stat(target, signal)
      if (info?.type !== 'file') throw new InputError('请选择普通图片文件。')
      if (info.size > MAX_AVATAR_SIZE) throw new InputError(AVATAR_SIZE_ERROR)
      const bytes = await fs.readBytes(target, signal, MAX_AVATAR_SIZE)
      const body = Buffer.from(bytes)
      signal?.throwIfAborted()
      await avatar.save(body, avatarType(body))
      return read()
    },
    settle: () => writes,
  }
}
