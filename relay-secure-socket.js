import { EventEmitter } from 'node:events'
import { performance } from 'node:perf_hooks'

import { decodeLocalWebRecord, MAX_WIRE_PAYLOAD, WIRE_DOWN_FLAG, WIRE_UP_FLAG } from './local-web-wire.js'

const CHUNK_BYTES = 16 * 1024
const MESSAGE_BYTES = 2 * 1024 * 1024
const MAX_SEND_BUFFER = 128 * 1024
const MAX_PENDING_MESSAGES = 128
const MAX_FRAGMENTS = MESSAGE_BYTES / CHUNK_BYTES
const FRAGMENT_TTL_MS = 30_000
const RELAY_BYTES_PER_MS = 100
const PROMPT_REPLY_BYTES = 4 * 1024
const ARTIFACT_REPLY_FLAG = 4
const BINARY_UPLOAD_FLAG = 5
const MAX_UPLOAD_HEADER_BYTES = 1024
const LIVENESS_FLAG = 2
const MAX_LEGACY_CONTROL_BYTES = 256
const COMPACT_PING_OPCODE = 0
const COMPACT_PONG_OPCODE = 1
export const LOCAL_WEB_WIRE_FLAG = WIRE_DOWN_FLAG

export function encodeArtifactReply(id, data) {
	if (typeof id !== 'string' || !/^i[1-9]\d{0,15}$/.test(id) || !data.length || data.length + id.length + 1 > CHUNK_BYTES) {
		return JSON.stringify({ id, ok: true, value: { data: data.toString('base64') } })
	}
	const headerLength = id.length + 1
	const packet = Buffer.allocUnsafe(headerLength + data.length)
	packet[0] = id.length
	packet.write(id, 1, 'ascii')
	data.copy(packet, headerLength)
	return packet
}

export function readRecord(data) {
	return Buffer.from(data).toString('base64')
}

export function handshakeStep(noise, session, data, socket) {
	noise.handshakeRead(session, readRecord(data))
	if (!noise.isHandshakeFinished(session)) {
		socket.send(Buffer.from(noise.handshakeWrite(session), 'base64'), { binary: true })
	}
	return noise.isHandshakeFinished(session)
}

export function sendControl(noise, session, socket, control, done) {
	sendProtected(noise, session, socket, Buffer.from(JSON.stringify(control)), done)
}

export function readControl(noise, session, data) {
	const value = Buffer.from(noise.decrypt(session, readRecord(data)), 'base64')
	if (value.length > 4096) throw new Error('Oversized encrypted control message')
	return JSON.parse(value.toString('utf8'))
}

function sendProtected(noise, session, socket, plaintext, done) {
	if (socket.readyState !== 1 || socket.bufferedAmount > MAX_SEND_BUFFER) throw new Error('Backpressured secure socket')
	const ciphertext = Buffer.from(noise.encrypt(session, plaintext.toString('base64')), 'base64')
	socket.send(ciphertext, { binary: true }, done)
}

export class RelaySecureSocket extends EventEmitter {
	constructor(socket, noise, session, transport, selected, compactReplies) {
		super()
		this.socket = socket
		this.noise = noise
		this.session = session
		this.transport = transport
		this.selected = selected
		this.compactReplies = compactReplies
		this.fragments = []
		this.inboundBytes = 0
		this.outgoing = []
		this.outboundBytes = 0
		this.nextSend = 0
		this.lastWasCompact = false
		this.closed = false
	}

	receive(data) {
		if (!this.selected() || this.closed) return
		const plaintext = Buffer.from(this.noise.decrypt(this.session, readRecord(data)), 'base64')
		const [flag] = plaintext
		const body = plaintext.subarray(1)
		if (flag === LIVENESS_FLAG) return this.receiveControl(body)
		if (flag === BINARY_UPLOAD_FLAG) return this.receiveUpload(body)
		if (flag === WIRE_UP_FLAG) return this.receiveLocalWeb(body)
		if ((flag !== 0 && flag !== 1) || !body.length || body.length > CHUNK_BYTES ||
			this.fragments.length >= MAX_FRAGMENTS || this.inboundBytes + body.length > MESSAGE_BYTES) {
			throw new Error('Invalid secure message fragment')
		}
		if (flag === 1) {
			if (!this.fragments.length) this.fragmentTimer = setTimeout(() => this.terminate(), FRAGMENT_TTL_MS).unref()
			this.fragments.push(body)
			this.inboundBytes += body.length
			return
		}
		clearTimeout(this.fragmentTimer)
		const message = this.fragments.length ? Buffer.concat([...this.fragments, body], this.inboundBytes + body.length) : body
		this.fragments = []
		this.inboundBytes = 0
		const value = JSON.parse(message.toString('utf8'))
		if (value?.type === 'ping' && Number.isSafeInteger(value.id) && value.id >= 0) {
			this.send(JSON.stringify({ type: 'pong', id: value.id }))
			return
		}
		this.emit('message', value)
	}

	receiveUpload(body) {
		if (this.fragments.length || body.length < 4 || body.length > CHUNK_BYTES) throw new Error('Invalid binary upload record')
		const headerLength = body.readUInt16BE(0)
		const bodyOffset = 2 + headerLength
		if (!headerLength || headerLength > MAX_UPLOAD_HEADER_BYTES || bodyOffset >= body.length) throw new Error('Invalid binary upload header')
		const { id, sessionId, uploadId, offset } = JSON.parse(body.toString('utf8', 2, bodyOffset))
		if (typeof id !== 'string' || !/^i[1-9]\d{0,15}$/.test(id)) throw new Error('Invalid binary upload request ID')
		this.emit('message', { id, ns: 'narwal', method: 'attachmentUpload',
			args: { action: 'append', sessionId, uploadId, offset, data: body.subarray(bodyOffset) } })
	}

	receiveLocalWeb(body) {
		if (this.fragments.length || body.length < 3 || body.length > MAX_WIRE_PAYLOAD) throw new Error('Invalid binary local web record')
		const { header, body: bytes } = decodeLocalWebRecord(WIRE_UP_FLAG, body)
		this.emit('message', { id: header.rid, ns: 'narwal', method: 'localWebSocketWrite',
			args: { wire: 1, id: header.id, socketId: header.socketId, data: bytes } })
	}

	receiveControl(body) {
		/*
		 * Stage A compact heartbeat: the whole plaintext record is `[2, opcode]`.
		 * Opcode 0 is a ping and is answered with an equally compact `[2, 1]` pong;
		 * a pong needs no reply. Unknown opcodes are ignored instead of closing an
		 * otherwise healthy connection, so a future opcode cannot take the link down.
		 */
		if (body.length === 1) {
			if (body[0] !== COMPACT_PING_OPCODE) return
			sendProtected(this.noise, this.session, this.socket,
				Buffer.from([LIVENESS_FLAG, COMPACT_PONG_OPCODE]))
			return
		}
		/*
		 * Pre-Stage-A clients keep sending the JSON liveness record under the same
		 * flag. Preserve it so mixed deployments answer both heartbeat dialects;
		 * malformed records are dropped without touching connection state.
		 */
		if (!body.length || body.length > MAX_LEGACY_CONTROL_BYTES) return
		let value
		try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) } catch { return }
		if (value?.type !== 'ping' || !Number.isSafeInteger(value.id) || value.id < 0) return
		const pong = Buffer.concat([Buffer.from([LIVENESS_FLAG]), Buffer.from(JSON.stringify({ type: 'pong', id: value.id }))])
		sendProtected(this.noise, this.session, this.socket, pong)
	}

	send(data, done, unary = false, flag) {
		const artifact = flag === undefined && Buffer.isBuffer(data)
		const body = Buffer.isBuffer(data) ? data : Buffer.from(data)
		if (this.closed || !this.selected()) return done?.(new Error('Secure socket is no longer active'))
		/* 带 flag 的记录必须整条落在一个 16 KiB 分块里，否则接收端会把续片当 JSON。 */
		if (flag !== undefined && body.length > MAX_WIRE_PAYLOAD) {
			done?.(new Error('Secure wire record too large'))
			return
		}
		if (!body.length || this.outboundBytes + body.length > MESSAGE_BYTES || this.outgoing.length >= MAX_PENDING_MESSAGES) {
			done?.(new Error('Secure message budget exhausted'))
			this.terminate()
			return
		}
		const compact = flag === undefined && this.compactReplies && unary && body.length <= CHUNK_BYTES
		this.outgoing.push({ body, offset: 0, wireBytes: 0, interleavedBytes: 0, done, compact, artifact, flag })
		this.outboundBytes += body.length
		this.writeNext()
	}

	writeNext() {
		if (this.closed || this.writing || !this.outgoing.length) return
		if (!this.selected()) return this.terminate()
		const head = this.outgoing[0]
		const mayInterleave = head.offset > 0 && !this.lastWasCompact
		// Bound interleaving during a fragmented message independently of the relay rate.
		const budget = Math.max(CHUNK_BYTES, head.offset / 4) - head.interleavedBytes
		const delay = Math.ceil(this.nextSend - performance.now())
		const promptReply = delay > 0 && !this.lastWasCompact
			? this.outgoing.findIndex(item => item.offset === 0 && item.compact &&
				item.body.length <= Math.min(PROMPT_REPLY_BYTES, budget)) : -1
		if (delay > 0 && promptReply < 0) {
			this.writeTimer ??= setTimeout(() => {
				this.writeTimer = null
				this.writeNext()
			}, delay).unref()
			return
		}
		clearTimeout(this.writeTimer)
		this.writeTimer = null
		const candidate = mayInterleave ? this.outgoing.findIndex(item => item.compact) : -1
		const interleave = candidate > 0 && this.outgoing[candidate].body.length <= budget ? candidate : 0
		const index = promptReply >= 0 ? promptReply : interleave
		const interruptedMessage = index > 0 && head.offset > 0
		const item = this.outgoing[index]
		const end = Math.min(item.offset + CHUNK_BYTES, item.body.length)
		const complete = end === item.body.length
		const plaintext = Buffer.allocUnsafe(end - item.offset + 1)
		plaintext[0] = item.flag ?? (item.artifact ? ARTIFACT_REPLY_FLAG : interruptedMessage ? 3 : complete ? 0 : 1)
		item.body.copy(plaintext, 1, item.offset, end)
		this.writing = true
		try {
			sendProtected(this.noise, this.session, this.socket, plaintext, error => {
				if (this.closed) return
				this.writing = false
				if (error) return this.terminate()
				item.offset = end
				item.wireBytes += plaintext.length + 16
				this.lastWasCompact = promptReply >= 0 || interruptedMessage
				if (interruptedMessage) head.interleavedBytes += item.body.length
				// An early reply borrows time from the next regular frame without raising the sustained rate.
				if (this.transport === 'relay') this.nextSend = Math.max(this.nextSend, performance.now()) +
					(plaintext.length + 16) / RELAY_BYTES_PER_MS
				if (complete) {
					this.outgoing.splice(index, 1)
					this.outboundBytes -= item.body.length
					item.done?.(undefined, item.wireBytes)
				}
				this.writeNext()
			})
		} catch {
			this.terminate()
		}
	}

	ping() { this.socket.ping() }
	close() { this.terminate() }

	terminate() {
		this.socket.terminate()
		this.finish()
	}

	finish() {
		if (this.closed) return
		this.closed = true
		clearTimeout(this.fragmentTimer)
		clearTimeout(this.writeTimer)
		this.fragments = []
		const outgoing = this.outgoing
		this.outgoing = []
		for (const item of outgoing) item.done?.(new Error('Secure socket closed'))
		this.emit('close')
	}
}
