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
    return require('node:crypto').createHash('sha256').update(Buffer.concat(parts)).digest('base64')
  } finally {
    socket.destroy()
  }
}
