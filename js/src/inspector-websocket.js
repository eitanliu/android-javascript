import { sha1 } from '@noble/hashes/legacy.js'

const handshakeSuffix = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function packet(opcode, body) {
  const length = body.length
  const head = Buffer.alloc(length < 126 ? 2 : length <= 65535 ? 4 : 10)
  head[0] = 0x80 | opcode
  if (head.length === 2) head[1] = length
  else if (head.length === 4) {
    head[1] = 126
    head.writeUInt16BE(length, 2)
  } else {
    head[1] = 127
    head.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([head, body])
}

function requestHead(text) {
  const [first, ...lines] = text.split('\r\n')
  const match = /^GET (\/[^ ]*) HTTP\/1\.1$/.exec(first)
  if (!match) return
  const headers = Object.create(null)
  for (const line of lines) {
    const index = line.indexOf(':')
    if (index <= 0) return
    const name = line.slice(0, index).toLowerCase()
    if (Object.hasOwn(headers, name)) return
    headers[name] = line.slice(index + 1).trim()
  }
  return { path: match[1], headers }
}

// 每个升级连接独占一个 Session。先核对本机来源、端口和本次打开生成的目标标识，再分配调试对象。
export function inspectorPeer(socket, service, attach) {
  let pending = Buffer.alloc(0)
  let fragments
  let channel
  let closed = false

  function release() {
    if (closed) return
    closed = true
    channel?.disconnect()
    channel = undefined
    pending = fragments = undefined
  }
  function finish(bytes) {
    release()
    socket.end(bytes, () => socket.destroy())
  }
  function http(status, data) {
    const json = data !== undefined
    const content = json ? JSON.stringify(data) : status
    const type = json ? 'application/json' : 'text/plain'
    finish('HTTP/1.1 ' + status + '\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Type: ' +
      type + '; charset=UTF-8\r\nContent-Length: ' + Buffer.byteLength(content) + '\r\n\r\n' + content)
  }
  function upgrade(request) {
    if (!request) return http('400 Bad Request')
    const { path, headers } = request
    if (headers.host !== service.authority ||
        headers.origin && !['devtools://devtools', 'chrome-devtools://devtools', 'http://' + service.authority].includes(headers.origin)) {
      return http('403 Forbidden')
    }
    if (!headers.upgrade) {
      const data = service.discovery(path.split('?')[0])
      return data ? http('200 OK', data) : http('400 Bad Request')
    }
    const key = headers['sec-websocket-key']
    if (path !== '/' + service.id || headers.upgrade.toLowerCase() !== 'websocket' ||
        !headers.connection?.toLowerCase().split(/\s*,\s*/).includes('upgrade') ||
        headers['sec-websocket-version'] !== '13' || !/^[a-zA-Z0-9+/]{22}==$/.test(key)) {
      return http('400 Bad Request')
    }
    const accept = Buffer.from(sha1(Buffer.from(key + handshakeSuffix))).toString('base64')
    channel = attach(message => {
      if (!closed && !socket.destroyed) socket.write(packet(1, Buffer.from(JSON.stringify(message))))
    })
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n')
  }
  function stop(code) {
    const status = Buffer.alloc(2)
    status.writeUInt16BE(code)
    finish(packet(8, status))
  }
  function receive(opcode, final, payload) {
    // Node Inspector 以无载荷的关闭帧应答，不回显客户端提供的状态码和原因。
    if (opcode === 8) return payload.length === 1 ? stop(1002) : finish(packet(8, Buffer.alloc(0)))
    if (opcode === 9) return socket.write(packet(10, payload))
    if (opcode === 10) return
    if (opcode === 2) return stop(1003)
    if (opcode === 1 && !fragments) fragments = []
    else if (opcode !== 0 || !fragments) return stop(1002)
    fragments.push(payload)
    if (!final) return
    const bytes = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments)
    fragments = undefined
    let text
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      return stop(1007)
    }
    channel.post(text)
  }
  function consume(chunk) {
    if (closed) return
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
    if (!channel) {
      const end = pending.indexOf('\r\n\r\n')
      if (end === -1) return
      const request = requestHead(pending.subarray(0, end).toString('latin1'))
      pending = pending.subarray(end + 4)
      upgrade(request)
    }
    while (!closed && pending.length >= 2) {
      const opcode = pending[0] & 15
      const final = !!(pending[0] & 128)
      let length = pending[1] & 127
      if (pending[0] & 112 || !(pending[1] & 128) || opcode >= 8 && (!final || length > 125)) return stop(1002)
      const offset = length < 126 ? 2 : length === 126 ? 4 : 10
      if (pending.length < offset + 4) return
      if (offset === 4) length = pending.readUInt16BE(2)
      if (offset === 10) length = Number(pending.readBigUInt64BE(2))
      if (!Number.isSafeInteger(length)) return stop(1009)
      if (offset === 4 && length < 126 || offset === 10 && length <= 65535) return stop(1002)
      const end = offset + 4 + length
      if (pending.length < end) return
      const payload = pending.subarray(offset + 4, end)
      for (let i = 0; i < payload.length; i++) payload[i] ^= pending[offset + (i % 4)]
      pending = pending.subarray(end)
      receive(opcode, final, payload)
    }
  }
  socket.on('data', consume)
  socket.once('error', () => socket.destroy())
  socket.once('close', release)
  return () => {
    release()
    socket.destroy()
  }
}
