import { WebSocket } from 'ws'

export function phoneClient(noise, pair, id, url, pattern = 'session') {
	const session = noise.createSession({
		pattern, initiator: true, privateKey: pair.phonePrivateKey,
		remotePublicKey: pair.desktopPublicKey, prologue: `narwal/v2/${pattern}/${id}`,
		...(pattern === 'pair' ? { psk: pair.secret } : {}),
	})
	const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 65535 })
	socket.binaryType = 'arraybuffer'
	const controls = []
	const frames = []
	let waiter
	let finished = false
	const deliver = value => (waiter ? (waiter(value), waiter = undefined) : controls.push(value))
	socket.on('message', data => {
		const bytes = Buffer.from(data).toString('base64')
		// 握手记录不是加密记录：必须区分，否则 decrypt 会报 invalid_session_state。
		if (!finished) {
			noise.handshakeRead(session, bytes)
			finished = noise.isHandshakeFinished(session)
			if (!finished) {
				socket.send(Buffer.from(noise.handshakeWrite(session), 'base64'), { binary: true })
				finished = noise.isHandshakeFinished(session)
			}
			return
		}
		const plaintext = Buffer.from(noise.decrypt(session, bytes), 'base64')
		// 业务帧带 1 字节 flag 前缀（RelaySecureSocket.receive），控制记录是裸 JSON。
		const framed = plaintext[0] === 0 || plaintext[0] === 1 || plaintext[0] === 3
		const body = framed ? plaintext.subarray(1) : plaintext
		const value = JSON.parse(body.toString('utf8'))
		frames.push({ value, framed })
		deliver(value)
	})
	const opened = new Promise((resolveOpen, rejectOpen) => {
		socket.once('open', resolveOpen)
		socket.once('error', rejectOpen)
	})
	const encrypt = plaintext => Buffer.from(noise.encrypt(session, plaintext.toString('base64')), 'base64')
	const send = control => socket.send(encrypt(Buffer.from(JSON.stringify(control))), { binary: true })
	// 激活后的业务帧必须带 flag=0 前缀，否则 RelaySecureSocket 会判为非法分段。
	const sendFrame = frame => socket.send(encrypt(Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(frame))])), { binary: true })
	const handshake = async () => {
		await opened
		socket.send(Buffer.from(noise.handshakeWrite(session), 'base64'), { binary: true })
	}
	const next = () => controls.length ? Promise.resolve(controls.shift())
		: new Promise(resolveNext => { waiter = resolveNext })
	const closed = new Promise(resolveClosed => socket.once('close', resolveClosed))
	return { socket, handshake, send, sendFrame, next, closed, controls, frames }
}

