// 中继 origin 的严格解析与优先级（从 relay-v2.js 拆出）。
//
// 面板会回显这个值，所以它只可能是一个 canonical `http(s)://authority`：
// 任何内嵌凭据、路径、查询、片段、控制字符都返回 null，由调用方省略该字段。

/**
 * 产品内置的公网 Relay 入口，仅作为面板展示的默认 origin。
 *
 * 它不含任何凭据；D2-A 起它也不再被用来构造配对邀请，新的中继授权走 D2-B 的 v3 客户端。
 */
export const DEFAULT_RELAY_URL = 'https://astropath.work'

/**
 * 严格解析一个中继 origin：只接受 http:/https:，只返回 canonical `origin`。
 *
 * `new URL().origin` 会剥离 userinfo/path/query/fragment；但内嵌凭据本身就该拒绝，
 * 不能让一颗带 token 的字符串借 canonical 化变成「合法入口」再回显到面板。非法即 null。
 */
const RELAY_ORIGIN_SHAPE = /^https?:\/\/[^/?#@\\\s]+(?:\/)?$/

export function strictRelayOrigin(value) {
	if (typeof value !== 'string') return null
	// 先拒控制字符：`trim()` 只去掉首尾空白，内嵌 NUL/换行会被 URL 解析器静默接受或截断。
	if (/[\x00-\x1f\x7f]/.test(value)) return null
	const raw = value.trim()
	if (!raw || raw.length > 512) return null
	/*
	 * 先按字节形状预检，再交给 URL 规范化。
	 *
	 * 只放行 `http(s)://<authority>` 与可选的一个根斜杠：`new URL()` 会静默接受并改写
	 * `?`、`#`、`..` 段落甚至 userinfo，等它归一化完再检查字段，就会把 `?`（search 为
	 * 空串）或 `/secret/..`（pathname 归一化成 `/`）当成合法 origin 放回面板。
	 */
	if (!RELAY_ORIGIN_SHAPE.test(raw)) return null
	let url
	try { url = new URL(raw) } catch { return null }
	if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
	// 归一化后再核一次：URL 可能把某些 authority 改写成带 userinfo/路径的形态。
	if (url.username || url.password || url.search || url.hash) return null
	if (url.pathname !== '/') return null
	if (url.origin === 'null') return null
	return url.origin
}

/**
 * 生效的 Relay origin。优先级：显式环境变量 > 桌面配置 > 产品内置默认。
 *
 * 非法配置返回 null（面板据此省略该字段）：绝不回显原值，也就不会把内嵌凭据带到面板。
 */
export function configuredRelayUrl(bridge) {
	const configured = process.env.NARWAL_RELAY_URL || bridge?.config?.relayV2?.url
	if (configured === undefined || configured === null || configured === '') return DEFAULT_RELAY_URL
	return strictRelayOrigin(configured)
}
