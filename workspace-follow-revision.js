import { createHash } from 'node:crypto'

export function workspaceRevision(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
	return createHash('sha256').update(JSON.stringify(value)).digest('base64url')
}

export function workspaceFollowFilter(envelope) {
	if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return undefined
	const knownRevision = typeof envelope.knownRevision === 'string'
		&& envelope.knownRevision.length > 0 && envelope.knownRevision.length <= 128
		? envelope.knownRevision
		: undefined
	let sawFirst = false
	return raw => {
		if (raw?.type === 'baseline') {
			const isFirst = !sawFirst
			sawFirst = true
			const revision = workspaceRevision(raw.value)
			if (!revision) return raw
			if (isFirst && knownRevision && knownRevision === revision) {
				return { type: 'unchanged', revision }
			}
			return { ...raw, revision }
		}
		if (raw?.type === 'replace') {
			sawFirst = true
			const revision = workspaceRevision(raw.value)
			return revision ? { ...raw, revision } : raw
		}
		sawFirst = true
		return raw
	}
}
