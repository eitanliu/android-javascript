// 只使用测试进程临时生成的身份，核对连接实际使用的证书。
module.exports = async function identity(port, options, credentials) {
  const tls = require('node:tls')
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const channel = tls.connect({ host: '127.0.0.1', port, ...options, ...credentials })
  const ready = once(channel, 'secureConnect')
  try {
    await ready
    assert.equal(channel.authorized, true)
    const [response] = await once(channel, 'data')
    assert.equal(response[0], 42)
    const local = channel.getX509Certificate()
    assert.ok(local)
    return local.fingerprint256
  } finally {
    channel.destroy()
  }
}
