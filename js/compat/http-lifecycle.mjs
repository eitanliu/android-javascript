// 每个请求只连接本例的 IPv4 回环端口。先收到 100 回应或指定长度的正文，再用公开接口取消。
async function exchange(require, port, scenario) {
  const assert = require('node:assert/strict')
  const http = require('node:http')
  const net = require('node:net')
  const { getEventListeners } = require('node:events')
  const partial = scenario.startsWith('partial-')
  const complete = scenario === 'complete'
  const action = partial ? scenario.slice(8) : scenario
  const reason = Object.assign(Error('cancel request'), { code: 'CANCEL' })
  const controller = new AbortController()
  const trace = []
  const errors = {}
  const states = {}
  const closed = {}
  function observe(target, name) {
    target.on('error', error => {
      errors[name] = error
      trace.push(name + ':error:' + error.code)
    })
    closed[name] = new Promise(resolve => target.once('close', () => {
      states[name] = [target.closed, target.destroyed]
      trace.push(name + ':close')
      resolve()
    }))
  }
  let socket
  let response
  let body = ''
  let info
  const timings = []
  const { PerformanceObserver } = require('node:perf_hooks')
  const observer = new PerformanceObserver(list => timings.push(...list.getEntries()))
  if (complete) observer.observe({ entryTypes: ['net', 'http'] })
  const request = http.request({
    host: '127.0.0.1', port, path: '/lifecycle', signal: controller.signal,
    createConnection() {
      socket = net.connect(port, '127.0.0.1')
      observe(socket, 'socket')
      return socket
    },
  })
  function cancel() {
    if (action === 'abort') request.abort()
    else if (action === 'signal') controller.abort(reason)
    else if (action === 'reason') request.destroy(reason)
    else if (action === 'destroy') request.destroy()
  }
  try {
    observe(request, 'request')
    for (const event of ['socket', 'finish', 'abort', 'continue']) request.once(event, () => trace.push(event))
    request.once('information', message => {
      info = message.statusCode
      trace.push('information')
      if (!partial) cancel()
    })
    request.once('response', message => {
      response = message
      trace.push('response')
      observe(response, 'response')
      response.once('aborted', () => trace.push('response:aborted'))
      response.once('end', () => trace.push('response:end'))
      response.on('data', chunk => {
        body += chunk.toString('ascii')
        if (partial && body === 'start') cancel()
      })
    })
    request.end()
    await Promise.all([closed.request, closed.socket])
    if (response) await closed.response
    const expected = ['socket', 'finish']
    const errorCode = action === 'signal' ? 'ABORT_ERR' : action === 'reason' ? 'CANCEL' : null
    if (partial || complete) expected.push('response')
    else expected.push('continue', 'information')
    if (action === 'abort') expected.push('abort')
    if (errorCode) expected.push('socket:error:' + errorCode, 'request:error:' + errorCode)
    if (complete) expected.push('response:end', 'response:close')
    if (scenario === 'peer-close') expected.push('request:error:ECONNRESET')
    expected.push('socket:close')
    if (partial) expected.push('response:aborted')
    else if (action === 'destroy' || action === 'abort') expected.push('request:error:ECONNRESET')
    expected.push('request:close')
    if (partial) expected.push('response:error:ECONNRESET', 'response:close')
    assert.deepEqual(trace, expected)
    assert.deepEqual(states.request, [true, true])
    assert.deepEqual(states.socket, [true, true])
    assert.equal(request.aborted, action === 'abort')
    assert.equal(request.socket, socket)
    assert.equal(info, partial || complete ? undefined : 100)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    if (errorCode) {
      assert.equal(errors.request, errors.socket)
      if (action === 'reason') assert.equal(errors.request, reason)
      else {
        assert.equal(errors.request.name, 'AbortError')
        assert.equal(errors.request.cause, reason)
      }
    }
    if (partial || complete) {
      assert.equal(response.statusCode, 200)
      assert.equal(response.complete, complete)
      assert.equal(response.aborted, partial)
      assert.deepEqual(states.response, [true, true])
      assert.equal(body, partial ? 'start' : 'done')
      if (partial) assert.equal(errors.response.cause, errors.request)
    }
    if (complete) {
      await new Promise(resolve => setImmediate(resolve))
      timings.push(...observer.takeRecords())
      const connection = timings.find(item => item.entryType === 'net' && item.name === 'connect')
      const client = timings.find(item => item.entryType === 'http' && item.name === 'HttpClient')
      assert.equal(timings.length, 2)
      assert.ok(connection.duration >= 0 && client.duration >= 0)
      assert.deepEqual(connection.detail, { host: '127.0.0.1', port })
      assert.equal(client.detail.req.method, 'GET')
      assert.equal(client.detail.req.url, 'http://127.0.0.1:' + port + '/lifecycle')
      assert.equal(client.detail.req.headers.host, '127.0.0.1:' + port)
      assert.equal(client.detail.res.statusCode, 200)
      assert.equal(client.detail.res.statusMessage, 'OK')
      assert.equal(client.detail.res.headers['content-length'], '4')
    }
    return { trace, states, body }
  } finally {
    observer.disconnect()
    request.destroy()
    socket?.destroy()
  }
}

// 只接受一条 GET，服务端不转发任何请求，保持提前取消时的读端直至对方关闭。
async function reference(require, scenario, run) {
  const { once } = require('node:events')
  const assert = require('node:assert/strict')
  const server = require('node:net').createServer()
  const finished = Promise.withResolvers()
  let peer
  server.on('connection', socket => {
    if (peer) return socket.destroy()
    peer = socket
    let request = ''
    let sent = false
    socket.on('error', finished.reject)
    socket.on('end', () => {
      if (sent) finished.resolve()
      else finished.reject(Error('Missing HTTP request'))
    })
    socket.on('data', data => {
      request += data.toString('ascii')
      if (sent || !request.includes('\r\n\r\n')) return
      try {
        assert.ok(request.startsWith('GET /lifecycle HTTP/1.1\r\n'))
        assert.ok(request.toLowerCase().includes('\r\nhost: 127.0.0.1:' + server.address().port + '\r\n'))
        sent = true
        if (scenario === 'complete') socket.end('HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndone')
        else if (scenario.startsWith('partial-')) socket.write('HTTP/1.1 200 OK\r\nContent-Length: 400\r\n\r\nstart')
        else {
          socket.write('HTTP/1.1 100 Continue\r\n\r\n')
          if (scenario === 'peer-close') socket.end()
        }
      } catch (error) {
        finished.reject(error)
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const [result] = await Promise.all([run(require, server.address().port, scenario), finished.promise])
    return result
  } finally {
    peer?.destroy()
    await new Promise(resolve => server.close(resolve))
  }
}

export function httpLifecycleCases() {
  const cancel = ['abort', 'destroy', 'reason', 'signal']
  return [...cancel, 'peer-close', 'complete', ...cancel.map(action => 'partial-' + action)].map(scenario => {
    const id = 'integration/http-lifecycle-' + scenario
    const verificationTypes = {
      'node:http.request': 'call', 'node:net.connect': 'call', 'node:http.ClientRequest.prototype.end': 'call',
      'node:http.ClientRequest.prototype.closed': 'getter', 'node:net.Socket.prototype.closed': 'getter',
      'node:net.Socket.prototype.destroyed': 'getter',
    }
    if (scenario.endsWith('abort')) verificationTypes['node:http.ClientRequest.prototype.abort'] = 'call'
    if (scenario.endsWith('destroy') || scenario.endsWith('reason')) verificationTypes['node:http.ClientRequest.prototype.destroy'] = 'call'
    if (scenario.startsWith('partial-') || scenario === 'complete') {
      verificationTypes['node:http.IncomingMessage.prototype.closed'] = 'getter'
      verificationTypes['node:http.IncomingMessage.prototype.destroyed'] = 'getter'
    }
    const apis = Object.keys(verificationTypes)
    return {
      id, category: 'integration', mode: 'http-lifecycle-loopback', filename: id + '.cjs',
      modules: ['node:http', 'node:net'], apis, verifiedApis: apis, verificationTypes,
      source: 'const run = ' + exchange.toString() + '\nconst scenario = ' + JSON.stringify(scenario) + '\n' +
        'if (typeof httpLifecyclePort === "number") return await run(require, httpLifecyclePort, scenario)\n' +
        'return await (' + reference.toString() + ')(require, scenario, run)',
    }
  })
}
