const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { once } = require('node:events')
const http = require('node:http')
const { test } = require('node:test')
const { promisify } = require('node:util')
const sandbox = require('./sandbox.cjs')

async function listen(t, handler) {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return 'http://127.0.0.1:' + server.address().port
}

async function nativeResult(script) {
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--experimental-eventsource', '--no-warnings', '-e', script + '.then(log => console.log(JSON.stringify(log)))',
  ])
  return JSON.parse(stdout)
}

// 在两个运行环境使用同一观察函数。保持测试进程存活，直到重连收到终止响应。
async function observe(origin) {
  const log = []
  for (const path of ['/redirect#fragment', '/wrong-type', '/refused']) {
    const source = new EventSource(origin + path, { node: { reconnectionTime: 30 } })
    let deadline
    try {
      await new Promise((resolve, reject) => {
        deadline = setTimeout(() => reject(Error('No terminal event')), 5000)
        const record = event => {
          log.push([source.url === origin + path, event.type, source.readyState, event.data, event.lastEventId])
          if (source.readyState === source.CLOSED) resolve()
        }
        source.onopen = source.onmessage = source.onerror = record
        source.addEventListener('ping', record)
      })
    } finally {
      clearTimeout(deadline)
      source.close()
    }
  }
  return log
}

// 测试桥只接受本次已绑定的回环地址，每个字节独立交付，覆盖 BOM、UTF-8 和 CRLF 跨块。
function transfer(origin, bodies) {
  return async (method, args, id) => {
    if (method === 'fetchStream') {
      const [url, verb, headers] = args
      assert.equal(new URL(url).origin, origin)
      const response = await fetch(url, { method: verb, headers, redirect: 'manual' })
      const result = { url, status: response.status, statusText: response.statusText, headers: [...response.headers] }
      const data = Buffer.from(await response.arrayBuffer())
      if (data.length) {
        bodies.set(id, data)
        result.stream = id
      } else result.body = ''
      return result
    }
    const [key] = args
    const bytes = bodies.get(key)
    if (method === 'fetchClose' || !bytes.length) {
      bodies.delete(key)
      return null
    }
    assert.equal(method, 'fetchRead')
    bodies.set(key, bytes.subarray(1))
    return bytes.subarray(0, 1).toString('base64')
  }
}

// 仅完整空行提交 id，损坏的 id 和 EOF 前的残缺消息不能改变下次请求。
test('eventSourceRedirectsAndReconnectsWithCommittedId', async t => {
  const requests = []
  const origin = await listen(t, (request, response) => {
    const id = request.headers['last-event-id']
    requests.push([request.url, id, request.headers.accept])
    if (request.url === '/redirect') return response.writeHead(307, { location: '/events' }).end()
    if (request.url === '/wrong-type') return response.writeHead(200, { 'content-type': 'text/plain' }).end('wrong')
    if (request.url === '/refused') return response.writeHead(403, { 'content-type': 'text/event-stream' }).end()
    if (id) return response.writeHead(204).end()
    response.writeHead(200, { 'content-type': 'Text/Event-Stream; charset=UTF-8' })
    response.end('\uFEFF: first\rid: one\r\rretry: 5\rdata:a\rdata\rdata:  b\r\r' +
      'id: bad\0id\r\nevent: ping\r\ndata: 雪\r\n\r\nid:\ndata:\n\nid: saved\n\nid: partial\ndata: missing\n')
  })
  const script = '(' + observe + ')(' + JSON.stringify(origin) + ')'
  const expected = await nativeResult(script)
  const native = requests.splice(0)
  assert.deepEqual(native.map(([path, id]) => [path, id]), [
    ['/redirect', undefined], ['/events', undefined], ['/events', 'saved'], ['/wrong-type', undefined], ['/refused', undefined],
  ])
  const bodies = new Map()
  const run = await sandbox({}, {}, { experimentalEventSource: true, fetchTransport: transfer(origin, bodies) })
  t.after(run.close)
  const result = await run('process.on("warning", () => {}); return JSON.stringify(await ' + script + ')', true)
  assert.deepEqual(JSON.parse(result), expected)
  assert.deepEqual(requests, native)
  assert.equal(bodies.size, 0)
})

async function invalidInputs(origin) {
  const failures = []
  function check(action) {
    try {
      action()
    } catch (error) {
      failures.push([error.name, error.code, error.message])
      return
    }
    throw Error('Expected failure')
  }
  const warnings = []
  process.on('warning', warning => warnings.push(warning.code))
  for (const options of [true, 2, 'test', { node: 1 }, { node: { reconnectionTime: Symbol() } }]) {
    check(() => new EventSource(origin, options))
  }
  for (const receiver of [null, {}, Object.create(EventSource.prototype)]) {
    for (const key of ['readyState', 'url', 'withCredentials', 'onopen', 'onmessage', 'onerror']) {
      const { get, set } = Object.getOwnPropertyDescriptor(EventSource.prototype, key)
      check(() => get.call(receiver))
      if (set) check(() => set.call(receiver, null))
    }
    check(() => EventSource.prototype.close.call(receiver))
  }
  const source = new EventSource(origin, { withCredentials: true })
  const log = []
  const closed = Promise.withResolvers()
  let synchronous = true
  source.onopen = source.onmessage = source.onerror = event => {
    log.push([event.type, source.readyState, synchronous])
    closed.resolve()
  }
  source.close()
  source.close()
  synchronous = false
  check(() => structuredClone(source))
  const deadline = setTimeout(() => closed.reject(Error('No abort event')), 5000)
  try {
    await closed.promise
  } finally {
    clearTimeout(deadline)
  }
  await new Promise(resolve => setImmediate(resolve))
  return [source.readyState, source.withCredentials, log, warnings, failures]
}

// 立即关闭会同步进入 CLOSED，异步收到一次 error。事件可能晚于第一轮 setImmediate。
test('eventSourceChecksReceiversAndClosesImmediately', async t => {
  let requests = 0
  const origin = await listen(t, (_, response) => {
    requests++
    response.writeHead(204).end()
  })
  const script = '(' + invalidInputs + ')(' + JSON.stringify(origin) + ')'
  const expected = await nativeResult(script)
  assert.deepEqual(expected.slice(0, 4), [2, true, [['error', 2, false]], ['UNDICI-ES']])
  assert.equal(requests, 0)
  const starts = []
  const run = await sandbox({}, {}, {
    experimentalEventSource: true,
    fetchTransport(method) {
      starts.push(method)
      throw Error('Unexpected request')
    },
  })
  t.after(run.close)
  assert.deepEqual(JSON.parse(await run('return JSON.stringify(await ' + script + ')', true)), expected)
  assert.deepEqual(starts, [])
})

// 两个临时来源仅授权第一个。重定向必须释放原正文并向宿主重新申请目标，不得直接跟随。
test('eventSourceChecksRedirectOriginsAndReleasesBodies', { timeout: 5000 }, async t => {
  let visits = 0
  const denied = await listen(t, (_, response) => {
    visits++
    response.writeHead(204).end()
  })
  const released = []
  const origin = await listen(t, (request, response) => {
    released.push(once(response, 'close'))
    if (request.url === '/redirect') response.writeHead(302, { location: denied })
    else if (request.url === '/stream') response.writeHead(200, { 'content-type': 'text/event-stream' })
    else response.writeHead(200, { 'content-type': 'text/event-stream-invalid' })
    response.write('data: real\n\n')
  })
  const starts = []
  const readers = new Map()
  const run = await sandbox({}, {}, {
    experimentalEventSource: true,
    async fetchTransport(method, args, id) {
      if (method === 'fetchStream') {
        const url = args[0]
        starts.push(url)
        if (new URL(url).origin !== origin) throw Object.assign(Error('Network origin denied'), { code: 'EACCES' })
        const response = await fetch(url, { redirect: 'manual', headers: args[2] })
        readers.set(id, response.body.getReader())
        return { url, status: response.status, headers: [...response.headers], stream: id }
      }
      const [key] = args
      const reader = readers.get(key)
      if (method === 'fetchClose') {
        readers.delete(key)
        return reader.cancel()
      }
      assert.equal(method, 'fetchRead')
      const { value, done } = await reader.read()
      return done ? null : Buffer.from(value).toString('base64')
    },
  })
  t.after(run.close)
  const result = await run(`
    process.on('warning', () => {})
    const trace = []
    for (const url of ${JSON.stringify([denied, origin + '/redirect', origin + '/wrong', origin + '/stream'])}) {
      const source = new EventSource(url)
      await new Promise(resolve => {
        source.onopen = () => trace.push('open')
        source.onmessage = source.onerror = event => {
          trace.push([event.type, source.readyState, event.data])
          source.close()
          resolve()
        }
      })
    }
    return JSON.stringify(trace)
  `, true)
  await Promise.all(released)
  assert.equal(released.length, 3)
  assert.equal(readers.size, 0)
  assert.equal(visits, 0)
  assert.deepEqual(starts, [denied + '/', origin + '/redirect', denied + '/', origin + '/wrong', origin + '/stream'])
  assert.deepEqual(JSON.parse(result), [
    ['error', 2, null], ['error', 2, null], ['error', 2, null], 'open', ['message', 1, 'real'],
  ])
})

// 在重连等待期间主动关闭。按异步资源的实际创建和销毁验收，无需等待重连间隔。
test('eventSourceCloseReleasesReconnectTimer', { timeout: 5000 }, async t => {
  let connections = 0
  const origin = await listen(t, (_, response) => {
    connections++
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('retry: 60000\n\ndata: complete\n\n')
  })
  const bodies = new Map()
  const run = await sandbox({}, {}, { experimentalEventSource: true, fetchTransport: transfer(origin, bodies) })
  t.after(run.close)
  const result = await run(`
    process.on('warning', () => {})
    const timers = new Map()
    const hook = require('node:async_hooks').createHook({
      init(id, type, parent, handle) {
        if (type === 'Timeout') timers.set(id, handle)
      },
      destroy(id) { timers.delete(id) },
    }).enable()
    const source = new EventSource(${JSON.stringify(origin)})
    try {
      const events = []
      source.onmessage = event => events.push(event.data)
      await new Promise(resolve => { source.onerror = resolve })
      events.push(source.readyState, [...timers.values()].map(timer => timer.hasRef()))
      source.close()
      await new Promise(resolve => setImmediate(resolve))
      events.push(source.readyState, timers.size)
      return JSON.stringify(events)
    } finally {
      source.close()
      hook.disable()
    }
  `, true)
  assert.deepEqual(JSON.parse(result), ['complete', 0, [false], 2, 0])
  assert.equal(connections, 1)
  assert.equal(bodies.size, 0)
})
