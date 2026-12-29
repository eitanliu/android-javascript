// 默认入口和启用实验选项后的构造器分别在独立会话核对。
function disabled(require) {
  const assert = require('node:assert/strict')
  assert.equal(typeof EventSource, 'undefined')
  assert.equal(Object.hasOwn(globalThis, 'EventSource'), false)
  return 'ok'
}

function parameters(require) {
  const assert = require('node:assert/strict')
  const Type = globalThis.EventSource
  assert.equal(typeof Type, 'function')
  assert.equal(Type.length, 1)
  assert.equal(Object.getPrototypeOf(Type.prototype), EventTarget.prototype)
  for (const [value, name] of ['CONNECTING', 'OPEN', 'CLOSED'].entries()) {
    assert.equal(Type[name], value)
    assert.equal(Type.prototype[name], value)
  }
  assert.throws(() => new Type(), {
    name: 'TypeError', message: 'EventSource constructor: 1 argument required, but 0 found.',
  })
  assert.throws(() => new Type(Symbol()), TypeError)
  assert.throws(() => new Type('invalid', 's'), {
    name: 'TypeError', message: 'EventSource constructor: Expected s to be one of: Null, Undefined, Object.',
  })
  const reason = Error('options')
  assert.throws(() => new Type('invalid', { get withCredentials() { throw reason } }), error => error === reason)
  assert.throws(() => new Type('invalid'), error =>
    error instanceof DOMException && error.name === 'SyntaxError' && error.code === 12 && error.message === 'TypeError: Invalid URL')
  for (const key of ['url', 'readyState', 'withCredentials', 'onopen', 'onmessage', 'onerror']) {
    const property = Object.getOwnPropertyDescriptor(Type.prototype, key)
    assert.throws(() => property.get.call({}), TypeError)
  }
  assert.throws(() => Type.prototype.close.call({}), { name: 'TypeError', code: 'ERR_INVALID_THIS' })
  return 'ok'
}

async function receive(require, port) {
  const assert = require('node:assert/strict')
  const origin = 'http://127.0.0.1:' + port
  const source = new EventSource(origin + '/events', { withCredentials: true })
  const done = Promise.withResolvers()
  const trace = []
  function collect(event) {
    trace.push([event.type, source.readyState, this === source && event.target === source && event.currentTarget === source,
      ...(event instanceof MessageEvent ? [event.data, event.lastEventId, event.origin === origin] : [])])
    if (event.data === 'resumed') {
      source.close()
      done.resolve()
    } else if (event.type === 'error' && source.readyState === source.CLOSED) {
      done.reject(Error('Unexpected terminal error ' + JSON.stringify(trace)))
    }
  }
  try {
    assert.equal(source.readyState, source.CONNECTING)
    assert.equal(source.url, origin + '/events')
    assert.equal(source.withCredentials, true)
    assert.deepEqual([source.onopen, source.onmessage, source.onerror], [null, null, null])
    source.addEventListener('probe', event => event.preventDefault(), { once: true })
    const probe = new Event('probe', { cancelable: true })
    assert.equal(source.dispatchEvent(probe), false)
    assert.equal(probe.defaultPrevented, true)
    assert.equal(source.dispatchEvent(new Event('probe', { cancelable: true })), true)
    source.onopen = source.onmessage = source.onerror = collect
    assert.equal(source.onopen, collect)
    assert.equal(source.onmessage, collect)
    assert.equal(source.onerror, collect)
    source.addEventListener('sample', collect)
    await done.promise
    assert.equal(source.readyState, source.CLOSED)
    assert.equal(source.close(), undefined)
    assert.deepEqual(trace, [
      ['open', 1, true], ['message', 1, true, '雪\ntwo', 'one', true],
      ['sample', 1, true, 'hello', 'one', true], ['error', 0, true],
      ['open', 1, true], ['message', 1, true, 'resumed', 'one', true],
    ])
    return trace
  } finally {
    source.close()
  }
}

// 第一条连接在 UTF-8 字符中间拆包，完整发送后断开。第二条保持响应打开，等待客户端主动取消。
async function reference(require, run) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const closed = Promise.withResolvers()
  let requests = 0
  const server = require('node:http').createServer((request, response) => {
    try {
      requests++
      assert.equal(request.method, 'GET')
      assert.equal(request.url, '/events')
      assert.equal(request.headers.accept, 'text/event-stream')
      assert.equal(request.headers['last-event-id'], requests === 1 ? undefined : 'one')
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=UTF-8', connection: 'close' })
      if (requests === 1) {
        const data = Buffer.from('\uFEFF: hi\r\nretry: 20\r\nid: one\r\ndata: 雪\r\ndata: two\r\n\r\nevent: sample\ndata: hello\n\n')
        const split = data.indexOf(0xe9) + 1
        response.write(data.subarray(0, split))
        setImmediate(() => response.end(data.subarray(split)))
      } else {
        assert.equal(requests, 2)
        response.on('close', closed.resolve)
        response.write('data: resumed\n\n')
      }
    } catch (error) {
      response.destroy()
      closed.reject(error)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const [result] = await Promise.all([run(require, server.address().port), closed.promise])
    assert.equal(requests, 2)
    return result
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

export function eventSourceCases() {
  const id = 'global.EventSource'
  const dispatch = id + '.prototype.dispatchEvent'
  const flags = ['--experimental-eventsource']
  function sample(name, source, options = {}) {
    const test = (options.mode ? 'integration/' : 'behavior/') + 'event-source-' + name
    return {
      id: test, filename: test + '.cjs', category: options.mode ? 'integration' : 'behavior',
      modules: ['global'], apis: Object.keys(options.sourceVerificationTypes ?? { [id]: null }), source, ...options,
    }
  }
  return [
    sample('default', 'return (' + disabled + ')(require)'),
    sample('parameters', 'return (' + parameters + ')(require)', { flags, sourceVerificationTypes: { [id]: 'error' } }),
    sample('loopback', 'const run = ' + receive + '\n' +
      'if (typeof eventSourcePort === "number") return await run(require, eventSourcePort)\n' +
      'return await (' + reference + ')(require, run)', {
      flags, mode: 'event-source-loopback', sourceVerificationTypes: { [id]: 'constructor', [dispatch]: 'call' },
    }),
  ]
}
