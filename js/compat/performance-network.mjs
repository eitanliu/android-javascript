// 两个 HTTP 样本只使用当前脚本自己创建的内存双工流。没有主机解析、监听或外部连接。
async function request(require) {
  const assert = require('node:assert/strict')
  const { PerformanceObserver, performance } = require('node:perf_hooks')
  const { once } = require('node:events')
  const { duplexPair } = require('node:stream')
  const entries = []
  const observer = new PerformanceObserver(list => entries.push(...list.getEntries()))
  observer.observe({ entryTypes: ['http'] })
  const [peer, socket] = duplexPair()
  const server = require('node:http').createServer()
  try {
    const arrived = once(server, 'request')
    const closed = once(peer, 'end')
    peer.resume()
    server.emit('connection', socket)
    peer.write('GET /timed HTTP/1.1\r\nHost: local.test\r\nConnection: close\r\nX-Probe: yes\r\n\r\n')
    const [, response] = await arrived
    response.setHeader('X-Reply', 'received')
    response.writeHead(201, 'Created')
    response.end('done')
    await closed
    await new Promise(resolve => setImmediate(resolve))
    entries.push(...observer.takeRecords())
    assert.equal(entries.length, 1)
    const [entry] = entries
    assert.equal(entry.entryType, 'http')
    assert.equal(entry.name, 'HttpRequest')
    assert.ok(entry.duration >= 0 && entry.startTime >= 0)
    assert.equal(entry.toJSON().detail, entry.detail)
    assert.equal(entry.detail.req.url, '/timed')
    assert.equal(entry.detail.req.method, 'GET')
    assert.equal(entry.detail.req.headers['x-probe'], 'yes')
    assert.equal(entry.detail.res.statusCode, 201)
    assert.equal(entry.detail.res.statusMessage, 'Created')
    assert.equal(entry.detail.res.headers['x-reply'], 'received')
    assert.deepEqual(performance.getEntriesByType('http'), [])
  } finally {
    observer.disconnect()
    peer.destroy()
    socket.destroy()
  }
  return 'ok'
}

async function frames(require) {
  const assert = require('node:assert/strict')
  const h2 = require('node:http2')
  const { once } = require('node:events')
  const { PerformanceObserver, performance } = require('node:perf_hooks')
  const entries = []
  const observer = new PerformanceObserver(list => entries.push(...list.getEntries()))
  observer.observe({ type: 'http2' })
  const [left, right] = require('node:stream').duplexPair()
  const server = h2.performServerHandshake(right)
  const client = h2.connect('http://local.test', { createConnection: () => left })
  try {
    const incoming = once(server, 'stream')
    const outgoing = client.request({ ':method': 'POST', ':path': '/timed' })
    const ended = once(outgoing, 'end')
    outgoing.resume()
    outgoing.end('query')
    const [stream] = await incoming
    stream.resume()
    stream.respond({ ':status': 201 })
    stream.end('answer')
    await ended
    const closed = Promise.all([once(server, 'close'), once(client, 'close')])
    client.destroy()
    server.destroy()
    await closed
    await new Promise(resolve => setImmediate(resolve))
    entries.push(...observer.takeRecords())
    const streams = entries.filter(entry => entry.name === 'Http2Stream')
    const sessions = entries.filter(entry => entry.name === 'Http2Session')
    assert.deepEqual(streams.map(entry => [entry.detail.id, entry.detail.bytesRead, entry.detail.bytesWritten]).sort(),
      [[1, 5, 6], [1, 6, 5]])
    assert.deepEqual(sessions.map(entry => entry.detail.type).sort(), ['client', 'server'])
    for (const entry of entries) {
      assert.equal(entry.entryType, 'http2')
      assert.ok(entry.duration >= 0 && entry.startTime >= 0)
      assert.ok(entry.detail.bytesRead > 0 && entry.detail.bytesWritten > 0)
    }
    for (const { detail } of sessions) {
      assert.equal(detail.streamCount, 1)
      assert.equal(detail.maxConcurrentStreams, 1)
      assert.ok(detail.framesSent > 0 && detail.framesReceived > 0)
      assert.ok(detail.streamAverageDuration >= 0)
    }
    for (const { detail } of streams) {
      assert.ok(detail.timeToFirstByte >= 0 && detail.timeToFirstByteSent >= 0 && detail.timeToFirstHeader >= 0)
    }
    assert.deepEqual(performance.getEntriesByType('http2'), [])
  } finally {
    observer.disconnect()
    client.destroy()
    server.destroy()
    left.destroy()
    right.destroy()
  }
  return 'ok'
}

export function networkPerformanceCases() {
  return [request, frames].map(run => {
    const id = 'behavior/performance-network-' + run.name
    const apis = ['node:perf_hooks.PerformanceObserver.prototype.observe',
      'node:perf_hooks.PerformanceObserver.prototype.takeRecords', 'node:perf_hooks.performance.getEntriesByType']
    return {
      id, filename: id + '.cjs', category: 'behavior',
      modules: ['node:perf_hooks', 'node:stream', run === frames ? 'node:http2' : 'node:http'], apis,
      verifiedApis: apis, verificationTypes: Object.fromEntries(apis.map(name => [name, 'call'])),
      source: 'return await (' + run.toString() + ')(require)',
    }
  })
}
