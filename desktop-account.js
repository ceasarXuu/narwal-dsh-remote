import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { userInfo } from 'node:os'

/**
 * 桌面端账户信息:macOS 全名 + 系统头像。
 * 头像来自 dscl 的 JPEGPhoto(十六进制),一次性读入并缓存,作为 data URL 下发给手机。
 */
export function readDesktopAccount() {
	try {
		let user = ''
		try {
			user = userInfo().username || ''
		} catch { /* fall through */ }
		if (!user) user = process.env.USER || process.env.LOGNAME || ''
		let name = ''
		if (process.platform === 'darwin') {
			try {
				name = String(execFileSync('id', ['-F'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim()
			} catch { /* fall through */ }
		}
		if (!name) name = user || 'desktop'
		let avatar = null
		let avatarVersion
		if (process.platform === 'darwin' && user) {
			try {
				const hex = String(execFileSync('dscl', ['.', '-read', `/Users/${user}`, 'JPEGPhoto'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }))
				/* dscl 输出形如 "JPEGPhoto:" 后跟按空格分组的十六进制,需先剔除标签行与空白 */
				const raw = hex
					.split('\n')
					.filter((line) => !line.includes(':'))
					.join('')
					.replace(/[^0-9a-fA-F]/g, '')
				if (raw.length > 256) {
					const buf = Buffer.from(raw, 'hex')
					if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) {
						avatar = `data:image/jpeg;base64,${buf.toString('base64')}`
						avatarVersion = createHash('sha256').update(buf).digest('hex')
					}
				}
			} catch { /* no avatar configured */ }
		}
		return { name, user, avatar, avatarVersion }
	} catch {
		return { name: 'desktop', user: '', avatar: null }
	}
}
