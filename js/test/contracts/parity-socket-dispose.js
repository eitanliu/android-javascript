const assert = require('node:assert/strict')
const { inspect } = require('node:util')
const { captureRejectionSymbol } = require('node:events')
const { BlockList, SocketAddress } = require('node:net')

// 未启动的传输层服务器没有需要关闭的句柄。HTTP 层仍调用 close 并报告状态。
for (const name of ['net', 'tls', 'http', 'https']) {
  const server = require('node:' + name).createServer()
  let count = 0
  server.on('close', () => count++)
  if (name === 'http' || name === 'https') {
    await assert.rejects(server[Symbol.asyncDispose](), { code: 'ERR_SERVER_NOT_RUNNING' })
    assert.equal(count, 1)
  } else {
    assert.equal(await server[Symbol.asyncDispose](), undefined)
    assert.equal(count, 0)
  }
  const failure = Error('rejected')
  const calls = []
  const socket = { destroy(reason) { calls.push(reason) } }
  server[captureRejectionSymbol](failure, name === 'tls' || name === 'https' ? 'secureConnection' : 'connection', socket)
  server.once('error', error => calls.push(error))
  server[captureRejectionSymbol](failure, 'other')
  assert.deepEqual(calls, [failure, failure])
}

// 发送头之前的失败应丢弃所有响应头，发送过的响应只能关闭。
const http = require('node:http').createServer()
const actions = []
const res = {
  getHeaderNames() { return ['a', 'b'] },
  removeHeader(key) { actions.push(key) },
  end(text) { actions.push([this.statusCode, text]) },
  destroy() { actions.push('destroy') },
}
http[captureRejectionSymbol](Error('before'), 'request', {}, res)
res.headersSent = true
http[captureRejectionSymbol](Error('after'), 'request', {}, res)
assert.deepEqual(actions, ['a', 'b', [500, 'Internal Server Error'], 'destroy'])

const udp = require('node:dgram').createSocket('udp4')
let closed = 0
udp.on('close', () => closed++)
await udp[Symbol.asyncDispose]()
await udp[Symbol.asyncDispose]()
assert.equal(closed, 1)
assert.throws(() => udp.close(), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })

// 地址解析使用 URL 的主机和默认端口规则。批量校验失败不应留下部分地址。
const address = SocketAddress.parse('127.1:80')
assert.deepEqual(address.toJSON(), { address: '127.0.0.1', port: 0, family: 'ipv4', flowlabel: 0 })
assert.equal(SocketAddress.parse('[::ffff:127.0.0.1]:4321').address, '::ffff:127.0.0.1')
assert.equal(inspect(address, { depth: 0 }), 'SocketAddress [Object]')
assert.throws(() => new SocketAddress({ port: '' }), { code: 'ERR_SOCKET_BAD_PORT' })
const rules = new BlockList()
assert.throws(() => rules.addAddresses(['192.0.2.1', 'bad']), { code: 'ERR_INVALID_ADDRESS' })
assert.equal(rules.size, 0)
assert.equal(inspect(rules), 'BlockList { rules: [] }')
rules.fromJSON('["Address: IPv4 192.0.2.3"]')
assert.equal(rules.check('192.0.2.3'), true)
assert.equal(rules.check('192.0.2.3', 'ipv6'), false)
assert.throws(() => rules.addRange('192.0.2.8', '192.0.2.1'), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => rules.removeSubnet('192.0.2.1', 33), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => rules.addCIDR('192.0.2.1/01'), { code: 'ERR_INVALID_ARG_VALUE' })
'ok'
