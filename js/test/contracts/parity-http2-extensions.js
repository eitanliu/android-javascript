const assert = require('node:assert/strict')
const http2 = require('node:http2')
const { once } = require('node:events')
const { duplexPair } = require('node:stream')

// 内存双工流承载真实 HTTP/2 帧。旁路记录原始字节，按帧长拆包，不假设每次写入恰好一个帧。
function frames(chunks) {
  const bytes = Buffer.concat(chunks)
  const packets = []
  for (let start = 0; start < bytes.length;) {
    const end = start + 9 + bytes.readUIntBE(start, 3)
    assert.ok(end <= bytes.length)
    packets.push({
      type: bytes[start + 3], stream: bytes.readUInt32BE(start + 5),
      payload: bytes.subarray(start + 9, end),
    })
    start = end
  }
  return packets
}

const service = http2.createServer({ settings: { headerTableSize: 512 }, origins: ['https://initial.example/path'] })
const sessions = []
async function open() {
  const [input, output] = duplexPair()
  const chunks = []
  input.on('data', chunk => chunks.push(chunk))
  const incoming = once(service, 'session')
  service.emit('connection', output)
  const client = http2.connect('http://unit.invalid', { createConnection: () => input })
  const ready = once(client, 'remoteSettings')
  const [server] = await incoming
  sessions.push(client, server)
  await ready
  return { client, server, chunks, input }
}

for (const server of [service, http2.createSecureServer()]) {
  assert.equal(server.updateSettings.length, 1)
  assert.equal(server.updateSettings({ maxConcurrentStreams: 3 }), undefined)
  assert.throws(() => server.updateSettings(null), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => server.updateSettings({ enablePush: 1 }), { code: 'ERR_HTTP2_INVALID_SETTING_VALUE', name: 'TypeError' })
  assert.throws(() => server.updateSettings({ maxFrameSize: 8 }), { code: 'ERR_HTTP2_INVALID_SETTING_VALUE', name: 'RangeError' })
}
for (const [value, code] of [['8', 'ERR_INVALID_ARG_TYPE'], [-1, 'ERR_OUT_OF_RANGE']]) {
  assert.throws(() => http2.connect('http://unit.invalid', {
    maxOriginSetSize: value, createConnection() { assert.fail('Invalid options must not open a connection') },
  }), { code })
}

const warnings = []
function warning(item) {
  if (item.code === 'DEP0194') warnings.push(item)
}
process.on('warning', warning)
try {
  const first = await open()
  assert.equal(first.client.remoteSettings.maxConcurrentStreams, 3)
  service.updateSettings({ maxConcurrentStreams: 5 })
  const { client, server, chunks, input } = await open()
  assert.equal(first.client.remoteSettings.maxConcurrentStreams, 3)
  assert.equal(client.remoteSettings.maxConcurrentStreams, 5)
  assert.equal(client.remoteSettings.headerTableSize, 512)
  assert.equal(server.altsvc.length, 2)
  assert.equal(server.origin.length, 0)
  assert.throws(() => server.origin('broken'), { code: 'ERR_INVALID_URL' })
  assert.throws(() => server.origin('data:text/plain,x'), { code: 'ERR_HTTP2_INVALID_ORIGIN' })
  assert.throws(() => server.origin({}), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => server.origin({ origin: 'x'.repeat(16383) }), { code: 'ERR_HTTP2_ORIGIN_LENGTH' })
  assert.throws(() => server.altsvc('clear', -1), { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => server.altsvc('clear', { origin: '' }), { code: 'ERR_HTTP2_ALTSVC_INVALID_ORIGIN' })
  assert.throws(() => server.altsvc('clear', null), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => server.altsvc('x\n', 1), { code: 'ERR_INVALID_CHAR' })
  assert.throws(() => server.altsvc('x'.repeat(16383), 1), { code: 'ERR_HTTP2_ALTSVC_LENGTH' })
  const alternatives = []
  const origins = []
  client.on('altsvc', (...args) => alternatives.push(args))
  client.on('origin', values => origins.push(values))
  const inbound = once(service, 'stream')
  const request = client.request()
  const [peer] = await inbound
  assert.equal(request.priority.length, 1)
  assert.equal(request.priority({ weight: 200, exclusive: true }), undefined)
  assert.equal(peer.priority(null), undefined)
  // 旧客户端仍可能发送 PRIORITY。等待后续 PING 的确认，证明该帧已被完整消费。
  const priorities = []
  server.on('priority', () => priorities.push('session'))
  peer.on('priority', () => priorities.push('stream'))
  input.write(Buffer.from('000005020000000001000000007f', 'hex'))
  await new Promise((resolve, reject) => client.ping(Buffer.from('12345678'), error => error ? reject(error) : resolve()))
  assert.deepEqual(priorities, [])
  assert.equal(peer.state.weight, 16)
  assert.equal(server.origin(), undefined)
  server.origin('https://EXAMPLE.org:443/a', new URL('https://test.invalid:8443/b'))
  server.altsvc('clear', 'https://EXAMPLE.org:443/path')
  server.altsvc('h2=":9000"', new URL('https://test.invalid:8443/b'))
  server.altsvc('h2=":8080"', { origin: 'https://custom.example' })
  server.altsvc('clear', peer.id)
  server.altsvc('clear', peer.id + 2)
  const closed = once(request, 'close')
  request.resume()
  peer.respond()
  peer.end('done')
  await closed
  assert.deepEqual(alternatives, [
    ['clear', 'https://example.org', 0],
    ['h2=":9000"', 'https://test.invalid:8443', 0],
    ['h2=":8080"', 'https://custom.example', 0],
    ['clear', '', 1],
  ])
  // RFC 8336 要求明文接收端忽略 ORIGIN，但服务端仍应按正确的长度和来源发送。
  assert.deepEqual(origins, [])
  assert.equal(client.originSet, undefined)
  const sent = frames(chunks)
  assert.deepEqual(sent.filter(packet => packet.type === 12).map(packet => [packet.stream, packet.payload.toString('latin1')]), [
    [0, '\x00\x17https://initial.example'],
    [0, '\x00\x13https://example.org\x00\x19https://test.invalid:8443'],
  ])
  assert.equal(sent.some(packet => packet.type === 2), false)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].name, 'DeprecationWarning')
  assert.throws(() => request.priority({}), { code: 'ERR_HTTP2_INVALID_STREAM' })
  server.destroy()
  assert.throws(() => server.origin(), { code: 'ERR_HTTP2_INVALID_SESSION' })
  assert.throws(() => server.altsvc('clear', 1), { code: 'ERR_HTTP2_INVALID_SESSION' })
} finally {
  process.off('warning', warning)
  for (const session of sessions) session.destroy()
  service.close()
}
'ok'
