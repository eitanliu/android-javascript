const assert = require('node:assert/strict')
const http = require('node:http')
const net = require('node:net')
const port = httpUpgradePort
const connect = action === 'abort' || action === 'unlisten'
const event = connect ? 'connect' : 'upgrade'
const controller = new AbortController()
const agent = new http.Agent()
const sentinel = Error('agent removal')
const errors = []
const events = []
let socket
agent.createConnection = () => {
  if (action === 'opening') {
    // 模拟连接尚未回包。等客户端真正开始等待 connect 时取消，不依赖设备握手速度。
    socket = new net.Socket()
    socket.connecting = true
    function waiting(name) {
      if (name !== 'connect') return
      socket.off('newListener', waiting)
      queueMicrotask(() => controller.abort())
    }
    socket.on('newListener', waiting)
    return socket
  }
  socket = net.connect(port, '127.0.0.1')
  if (action === 'timeout') return socket
  socket.once('agentRemove', () => {
    events.push('removed')
    if (action === 'throw') throw sentinel
    if (action === 'abort') request.abort()
    if (action === 'signal') controller.abort()
    if (action === 'unlisten') request.removeAllListeners(event)
  })
  return socket
}
const request = http.request({
  host: '127.0.0.1', port, agent, signal: controller.signal,
  method: connect ? 'CONNECT' : 'GET',
  path: connect ? '127.0.0.1:' + port : '/switch',
  headers: connect ? {} : { Connection: 'Upgrade', Upgrade: 'example' },
})
try {
  const closed = new Promise(resolve => request.once('close', resolve))
  const released = new Promise(resolve => socket.once('close', resolve))
  request.on('error', error => {
    if (action === 'timeout') events.push('error')
    errors.push(error)
  })
  if (action === 'timeout') {
    socket.once('close', () => events.push('socket-close'))
    request.once('close', () => events.push('request-close'))
  }
  request.on(event, () => events.push(event))
  if (action === 'timeout') {
    request.setTimeout(50, () => {
      events.push('timeout')
      request.destroy()
    })
  }
  request.end()
  await closed
  assert.equal(socket.destroyed, true)
  await released
  // 超时取消时，解析器先观察到套接字关闭，随后才释放 Agent 中的活动请求。
  await new Promise(resolve => setImmediate(resolve))
  const opening = action === 'opening'
  assert.deepEqual(events, action === 'timeout'
    ? ['timeout', 'socket-close', 'error', 'request-close'] : opening ? [] : ['removed'])
  if (action === 'throw') assert.deepEqual(errors, [sentinel])
  else if (action === 'timeout') {
    assert.deepEqual(errors.map(error => [error.name, error.code, error.message]), [['Error', 'ECONNRESET', 'socket hang up']])
  }
  else if (action === 'signal' || opening) assert.deepEqual(errors.map(error => error.code), ['ABORT_ERR'])
  else assert.deepEqual(errors, [])
  for (const name of ['connect', 'secureConnect', 'error', 'close', 'agentRemove']) {
    assert.equal(socket.listenerCount(name), 0, name)
  }
  assert.equal(agent.totalSocketCount, 0)
  assert.deepEqual(Object.keys(agent.sockets), [])
  return 'ok'
} finally {
  socket.destroy()
  agent.destroy()
}
