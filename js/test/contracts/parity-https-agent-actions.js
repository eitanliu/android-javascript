const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const https = require('node:https')
const net = require('node:net')

// 无效 TLS 版本在解析地址或连接网络前失败。
const agent = new https.Agent({ keepAlive: true, maxSockets: 1, timeout: 2400, agentKeepAliveTimeoutBuffer: 500 })
const socket = new net.Socket()
try {
  assert.throws(() => agent.createConnection({ minVersion: 'invalid-version' }), {
    code: 'ERR_TLS_INVALID_PROTOCOL_VERSION',
  })
  const headers = { 'keep-alive': 'timeout=2' }
  socket._httpMessage = { res: { headers } }
  assert.equal(agent.keepSocketAlive(socket), true)
  assert.equal(socket.timeout, 1500)
  headers['keep-alive'] = 'timeout=0'
  assert.equal(agent.keepSocketAlive(socket), false)

  // 由标准 Agent 处理外部请求。替换拨号入口，确认选项转换和原始异常传递，不建立套接字。
  const failure = new Error('connection cancelled')
  const seen = []
  agent.createConnection = (options, callback) => {
    seen.push([options.host, options.port, options.path, options.servername])
    callback(failure)
  }
  const request = new EventEmitter()
  request.getHeader = name => name === 'host' ? 'service.example:443' : undefined
  const reply = new Promise(resolve => { request.onSocket = (...args) => resolve(args) })
  assert.equal(agent.addRequest(request, { host: '127.0.0.1', port: 443 }), undefined)
  // 建连同步失败不占用名额。在交回事件循环之前，下一请求就能取得套接字。
  assert.equal(agent.totalSocketCount, 0)
  assert.deepEqual(seen, [['127.0.0.1', 443, null, 'service.example']])

  // 成功路径也使用未连接的内存对象，测试套接字身份与请求单独指定的超时。
  const provided = new net.Socket()
  try {
    agent.createConnection = () => provided
    request.timeout = 2350
    const assigned = []
    request.onSocket = (...args) => assigned.push(args)
    agent.addRequest(request, { host: '127.0.0.1', port: 443 })
    assert.equal(assigned.length, 1)
    assert.equal(assigned[0].length, 1)
    assert.equal(assigned[0][0], provided)
    assert.equal(provided.timeout, 2350)
    assert.equal(agent.totalSocketCount, 1)
    const [connection, error] = await reply
    assert.equal(connection, undefined)
    assert.equal(error, failure)
  } finally {
    provided.destroy()
  }
} finally {
  socket.destroy()
  agent.destroy()
}
'ok'
