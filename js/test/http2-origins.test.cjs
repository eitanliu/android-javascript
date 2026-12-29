const assert = require('node:assert/strict')
const { parsePKCS12 } = require('node:crypto')
const { test } = require('node:test')
const { bundle } = require('./audit/rsa-fixture.cjs')
const { listen, receive } = require('../../runtime/src/androidTest/assets/system-only/http2-origins.cjs')

// 使用本次生成的回环服务证书，验证真正的 TLS 与 h2 协商以及同一连接中的来源移除。
test('secureOriginSetAndMisdirectedRequest', { timeout: 15000 }, async () => {
  const pfx = Buffer.from(bundle().input.bundle, 'base64')
  const passphrase = 'fixture'
  const ca = parsePKCS12(pfx, { passphrase }).certificate.toString()
  const server = await listen({ pfx, passphrase })
  try {
    assert.equal(await receive(server.port, { ca, servername: 'fixture.test' }), 'ok')
    assert.equal(await server.result, 'ok')
  } finally {
    await server.close()
  }
})
