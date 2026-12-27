const assert = require('node:assert/strict')
const { once } = require('node:events')
for (const api of [require('node:http'), require('node:https')]) {
  // 无效信号必须在连接器运行前被拒绝。已取消的请求和不可阻断的内部监听都保留取消原因。
  let opened = false
  assert.throws(() => api.request({ signal: {}, createConnection() { opened = true } }), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(opened, false)
  for (const preAborted of [true, false]) {
    const controller = new AbortController()
    const reason = new Error('stop')
    if (preAborted) controller.abort(reason)
    else controller.signal.addEventListener('abort', event => event.stopImmediatePropagation(), { once: true })
    const order = []
    const request = api.request({
      signal: controller.signal,
      createConnection(options) {
        assert.equal(Object.hasOwn(options, 'signal'), false)
        order.push('connect')
        return new (require('node:net').Socket)()
      },
    })
    assert.equal(request.destroyed, preAborted)
    assert.equal(request.socket, null)
    const closed = new Promise(resolve => request.once('close', resolve))
    request.on('socket', () => order.push('socket'))
    request.on('error', error => {
      assert.equal(error.name, 'AbortError')
      assert.equal(error.code, 'ABORT_ERR')
      assert.equal(error.cause, reason)
      order.push('error')
    })
    controller.abort(reason)
    assert.equal(request.destroyed, true)
    await closed
    assert.equal(request.socket, null)
    assert.deepEqual(order, ['connect', 'error'])
    assert.equal(require('node:events').getEventListeners(controller.signal, 'abort').length, 0)
  }
  for (const mode of ['throw', 'callback', 'delayed', 'agent']) {
    const events = []
    const cause = Object.assign(new Error('connection failure'), { code: 'EACCES' })
    const createConnection = (options, callback) => {
      events.push('connect')
      assert.equal(options.host, 'example.test')
      assert.equal(Number(options.port), 18080)
      assert.equal(options.path, mode === 'agent' ? null : undefined)
      if (mode === 'throw') throw cause
      if (mode === 'callback') callback(cause)
      else setTimeout(() => {
        callback(cause)
        callback(new Error('duplicate'))
      }, 5)
    }
    const options = { host: 'example.test', port: 18080, path: '/path', createConnection }
    if (mode === 'agent') {
      options.agent = new api.Agent()
      options.agent.createConnection = createConnection
      options.createConnection = () => assert.fail('Unexpected direct connection')
    }
    const request = api.request(options)
    events.push('created')
    assert.equal(request.agent, options.agent)
    request.on('socket', () => events.push('socket'))
    request.on('finish', () => events.push('finish'))
    const failure = once(request, 'error')
    request.end()
    const [error] = await failure
    assert.equal(error, cause)
    assert.deepStrictEqual(events, ['connect', 'created'])
    request.destroy()
    options.agent?.destroy()
  }
}
'ok'
