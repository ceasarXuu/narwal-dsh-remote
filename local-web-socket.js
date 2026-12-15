import { randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'

import { createLoopbackConnection } from './local-web-http.js'

const HANDSHAKE_TIMEOUT = 5_000
export const LEGACY_READ_WAIT = 8_000
export const WIRE_READ_WAIT = 24_000
const WRITE_TIMEOUT = 8_000

// Keep reads pull-based so Node's socket buffer applies backpressure when the phone is slow.
/** @returns {Promise<'readable'|'end'|'close'|'timeout'>} */
export function waitForReadable(socket, timeout) {
	return new Promise(resolve => {
		const finish = reason => {
			clearTimeout(timer)
			socket.off('readable', onReadable)
			socket.off('end', onEnd)
			socket.off('close', onClose)
			resolve(reason)
		}
		const onReadable = () => finish('readable')
		const onEnd = () => finish('end')
		const onClose = () => finish('close')
		const timer = setTimeout(() => finish('timeout'), timeout).unref()
		socket.once('readable', onReadable)
		socket.once('end', onEnd)
		socket.once('close', onClose)
	})
}

export class LocalWebSocket {
	constructor(device, blockBytes, wire = false, readWait) {
		this.id = randomUUID()
		this.device = device
		this.blockBytes = blockBytes
		this.wire = wire === true
		/* 真实调用走 24 秒；测试可以注入更短的空闲读超时。 */
		this.readWait = Number.isSafeInteger(readWait) && readWait > 0
			? readWait : (this.wire ? WIRE_READ_WAIT : LEGACY_READ_WAIT)
	}

	open(port, path, headers, maxHeaderSize, grant) {
		const hostname = grant?.host === '[::1]' ? '::1' : grant?.host === 'localhost' ? 'localhost' : '127.0.0.1'
		return new Promise((resolve, reject) => {
			const request = this.request = httpRequest({
				hostname, port, path, headers, agent: false, maxHeaderSize,
				createConnection: (_options, callback) => createLoopbackConnection(grant, port, callback),
			})
			const timer = setTimeout(() => request.destroy(new Error('WebSocket upgrade timed out')), HANDSHAKE_TIMEOUT).unref()
			request.once('error', error => {
				clearTimeout(timer)
				reject(error)
			})
			request.once('response', response => {
				clearTimeout(timer)
				response.destroy()
				reject(new Error('Desktop service did not upgrade to WebSocket'))
			})
			request.once('upgrade', (response, socket, head) => {
				clearTimeout(timer)
				socket.on('error', () => { /* A failed socket reaches EOF on the next read. */ })
				socket.pause()
				this.socket = socket
				this.head = head
				resolve(response)
			})
			request.end()
		})
	}

	readBlock() {
		const { socket } = this
		const head = this.head.subarray(0, this.blockBytes)
		this.head = this.head.subarray(head.length)
		const count = Math.min(this.blockBytes - head.length, socket.readableLength)
		const body = count ? socket.read(count) : null
		const eof = !this.head.length && !socket.readableLength && this.ended()
		if (!head.length && !body && !eof) return
		const bytes = body && head.length ? Buffer.concat([head, body]) : body ?? head
		return { bytes, eof }
	}

	ended() {
		return this.socket.readableEnded === true || this.socket.destroyed === true
	}

	async read() {
		if (!this.socket || this.reading) throw new Error('WebSocket read unavailable')
		this.reading = true
		try {
			const deadline = Date.now() + this.readWait
			for (;;) {
				const block = this.readBlock()
				if (block) return block
				const remaining = deadline - Date.now()
				if (remaining <= 0) {
					/* 真正空闲超时：继续轮询；只有流确实结束/关闭时才上报空 EOF。 */
					return { bytes: Buffer.alloc(0), eof: this.ended() }
				}
				const reason = await waitForReadable(this.socket, remaining)
				/*
				 * 远端结束时 Node 先发 `readable`，此时 `readableEnded` 仍是 false。
				 * 空读不能因此提前返回 eof:false：必须再等 `end`/`close`，或等到真正超时。
				 */
				if (reason === 'end' || reason === 'close') {
					const final = this.readBlock()
					return final ?? { bytes: Buffer.alloc(0), eof: true }
				}
			}
		} finally {
			this.reading = false
		}
	}

	async write(bytes) {
		const { socket } = this
		if (!bytes?.length || !socket?.writable || this.writing) throw new Error('WebSocket write unavailable')
		this.writing = true
		try {
			await new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					socket.destroy()
					reject(new Error('WebSocket write timed out'))
				}, WRITE_TIMEOUT).unref()
				socket.write(bytes, error => {
					clearTimeout(timer)
					if (error) reject(error)
					else resolve()
				})
			})
		} finally {
			this.writing = false
		}
	}

	close() {
		this.socket?.destroy()
		this.request?.destroy()
	}
}
