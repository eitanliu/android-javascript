// 只返回本次回环握手的应用协议数据摘要。两种环境都使用同一组标签和字节视图。
module.exports = async function compare(port, options) {
  const assert = require('node:assert/strict')
  const tls = require('node:tls')
  const { once } = require('node:events')
  const socket = tls.connect({ host: '127.0.0.1', port, ...options, ALPNProtocols: ['first', 'runtime-test'] })
  try {
    await once(socket, 'secureConnect')
    assert.equal(socket.authorized, true)
    assert.equal(process.features.tls_alpn, true)
    assert.equal(socket.alpnProtocol, 'runtime-test')
    const group = socket.getEphemeralKeyInfo()
    assert.ok(group.type === 'ECDH' || group.type === 'TLSGroup')
    assert.ok(group.name)
    if (group.name === 'X25519') assert.equal(group.size, 253)
    if (socket.getProtocol() === 'TLSv1.2') {
      const ticket = socket.getTLSTicket()
      assert.ok(Buffer.isBuffer(ticket) && ticket.length > 0)
      assert.notEqual(ticket, socket.getTLSTicket())
      assert.ok(ticket.equals(socket.getTLSTicket()))
      assert.ok(socket.getCipher().standardName.startsWith('TLS_'))
      assert.ok(!socket.getCipher().name.includes('_WITH_'))
    }
    const ready = once(socket, 'data')
    const label = 'EXPORTER-android-runtime-test'
    const bytes = Uint8Array.of(0, 3, 5, 7, 0)
    const parts = [
      socket.exportKeyingMaterial(16, label),
      socket.exportKeyingMaterial(24, label, Buffer.alloc(0)),
      socket.exportKeyingMaterial(32, label, new DataView(bytes.buffer, 1, 3)),
    ]
    for (const part of parts) assert.ok(Buffer.isBuffer(part))
    assert.deepStrictEqual(parts.map(part => part.length), [16, 24, 32])
    const [response] = await ready
    assert.equal(response[0], 1)
    let submitted
    const renegotiated = await new Promise(resolve => {
      submitted = socket.renegotiate({}, error => resolve(error?.code ?? 'complete'))
    })
    if (socket.getProtocol() === 'TLSv1.3') {
      assert.equal(submitted, false)
      assert.equal(renegotiated, 'ERR_SSL_WRONG_SSL_VERSION')
    } else {
      assert.equal(submitted, true)
      if (process.platform === 'android') {
        assert.ok(['complete', 'ERR_TLS_RENEGOTIATION_UNSUPPORTED'].includes(renegotiated))
      } else assert.equal(renegotiated, 'complete')
    }
    globalThis.lastNegotiation = renegotiated
    return require('node:crypto').createHash('sha256').update(Buffer.concat(parts)).digest('base64')
  } finally {
    socket.destroy()
  }
}
