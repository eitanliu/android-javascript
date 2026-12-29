// 连接提供者只交付本例创建的未连接对象。核对取消、归还、再次分配和最终释放，不发送网络请求。
async function deferredSocket(require, module, keepAlive) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const api = require(module)
  const Type = module === 'node:http' ? require('node:net').Socket : require('node:tls').TLSSocket
  const agent = new api.Agent({ keepAlive })
  const options = { agent, host: '127.0.0.1', port: 18080 }
  const handlers = []
  agent.createConnection = (settings, callback) => {
    handlers.push(callback)
  }
  const socket = new Type()
  const entries = record => Object.values(record).flat()
  const order = []
  socket.on('free', () => order.push('free'))
  agent.on('free', value => {
    assert.equal(value, socket)
    order.push('returned')
  })
  const closed = new Promise(resolve => socket.once('close', resolve))
  try {
    const request = api.request(options)
    assert.equal(request.shouldKeepAlive, keepAlive)
    const cancelled = once(request, 'abort')
    const complete = once(request, 'close')
    request.on('close', () => order.push('closed'))
    request.abort()
    await cancelled
    assert.equal(request.closed, false)
    assert.equal(handlers.length, 1)
    handlers.shift()(null, socket)
    await complete
    assert.equal(request.socket, null)
    assert.deepEqual(order, ['free', 'returned', 'closed'])
    if (!keepAlive) {
      await closed
      assert.equal(socket.destroyed, true)
      assert.equal(agent.totalSocketCount, 0)
      assert.deepEqual(entries(agent.freeSockets), [])
      return 'ok'
    }
    assert.equal(socket.destroyed, false)
    assert.equal(agent.totalSocketCount, 1)
    assert.deepEqual(entries(agent.sockets), [])
    assert.equal(entries(agent.freeSockets).length, 1)
    assert.equal(entries(agent.freeSockets)[0], socket)
    const next = api.request(options)
    assert.equal(next.reusedSocket, true)
    assert.equal(handlers.length, 0)
    assert.equal((await once(next, 'socket'))[0], socket)
    assert.equal(next.socket, socket)
    assert.deepEqual(entries(agent.freeSockets), [])
    assert.equal(entries(agent.sockets)[0], socket)
    assert.equal(agent.totalSocketCount, 1)
    const reason = Error('finished')
    const failed = once(next, 'error')
    const released = new Promise(resolve => next.once('close', resolve))
    next.destroy(reason)
    assert.equal((await failed)[0], reason)
    await Promise.all([closed, released])
    assert.equal(agent.totalSocketCount, 0)
    assert.deepEqual(entries(agent.sockets), [])
    assert.deepEqual(entries(agent.freeSockets), [])
    return 'ok'
  } finally {
    socket.destroy()
    agent.destroy()
  }
}

// 即使首个请求未发出，也不能把已到达的数据或另一个端口的套接字交给后续请求。
async function poolIsolation(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const { Socket } = require('node:net')
  const http = require('node:http')
  const agent = new http.Agent({ keepAlive: true })
  let deliver
  agent.createConnection = (settings, callback) => { deliver = callback }
  async function cancel(port, socket) {
    deliver = undefined
    const request = http.request({ host: '127.0.0.1', port, agent })
    assert.equal(request.reusedSocket, false)
    const done = once(request, 'close')
    request.abort()
    deliver(null, socket)
    await done
  }
  const first = new Socket()
  const second = new Socket()
  const unread = new Socket()
  try {
    const rejected = once(unread, 'close')
    unread.push(Buffer.from('buffered'))
    await cancel(18080, unread)
    await rejected
    assert.equal(unread.destroyed, true)
    assert.equal(agent.totalSocketCount, 0)
    await cancel(18080, first)
    await cancel(18081, second)
    assert.equal(agent.totalSocketCount, 2)
    assert.equal(Object.keys(agent.freeSockets).length, 2)
    const released = Promise.all([once(first, 'close'), once(second, 'close')])
    agent.destroy()
    await released
    assert.equal(agent.totalSocketCount, 0)
    assert.deepEqual(Object.keys(agent.freeSockets), [])
    assert.deepEqual(Object.keys(agent.sockets), [])
    return 'ok'
  } finally {
    first.destroy()
    second.destroy()
    unread.destroy()
    agent.destroy()
  }
}

export function agentReviewCases() {
  const cases = ['node:http', 'node:https'].flatMap(module => [true, false].map(keepAlive => {
    const id = 'behavior/review-' + module.slice(5) + '-agent-' + (keepAlive ? 'reuse' : 'release')
    const verificationTypes = {
      [module + '.Agent']: 'constructor',
      [module + '.request']: 'call',
      'node:http.ClientRequest.prototype.abort': 'call',
      'node:http.ClientRequest.prototype.closed': 'getter',
    }
    const apis = Object.keys(verificationTypes)
    return {
      id, category: 'behavior', filename: id + '.cjs',
      modules: [...new Set([module, 'node:http'])], apis, verifiedApis: apis, verificationTypes,
      verifiedBranches: { [module + '.request']: 'cancel-before-connect' },
      source: 'return await (' + deferredSocket.toString() + ')(require, ' + JSON.stringify(module) + ', ' + keepAlive + ')',
    }
  }))
  const id = 'behavior/review-http-agent-isolation'
  const verificationTypes = {
    'node:http.Agent.prototype.destroy': 'call',
    'node:net.Socket': 'constructor',
    'node:net.Socket.prototype.push': 'call',
  }
  const apis = Object.keys(verificationTypes)
  cases.push({
    id, category: 'behavior', filename: id + '.cjs', modules: ['node:http', 'node:net'],
    apis, verifiedApis: apis, verificationTypes,
    source: 'return await (' + poolIsolation.toString() + ')(require)',
  })
  return cases
}
