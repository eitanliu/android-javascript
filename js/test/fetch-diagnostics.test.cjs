const assert = require('node:assert/strict')
const { once } = require('node:events')
const { readFileSync } = require('node:fs')
const http = require('node:http')
const { test } = require('node:test')
const check = require('./audit/fetch-diagnostics.cjs')
const sandbox = require('./sandbox.cjs')

// 用原生 Node 核对诊断事件和线上请求头，发送回执和首段回执分别控制服务端两个阶段。
test('observeNativeFetch', { timeout: 10000 }, async t => {
  const sent = Promise.withResolvers()
  const first = Promise.withResolvers()
  let headers
  const server = http.createServer(async (req, res) => {
    headers = req.headers
    req.resume()
    await sent.promise
    res.writeHead(200, { 'content-type': 'text/event-stream', trailer: 'X-End' })
    res.write('first')
    await first.promise
    res.addTrailers({ 'X-End': 'done' })
    res.end('second')
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  assert.equal(await check(origin, stage => (stage === 'sent' ? sent : first).resolve()), 'ok')
  assert.equal(headers.accept, '*/*')
  assert.equal(headers['accept-language'], '*')
  assert.equal(headers['sec-fetch-mode'], 'cors')
  assert.equal(headers['user-agent'], 'node')
})

// 原生流式上传和中途取消。保留显式传入的请求头。
test('observeNativeFetchCancel', { timeout: 10000 }, async t => {
  let request
  const server = http.createServer((req, res) => {
    request = req
    req.resume()
    req.on('end', () => res.write('hello'))
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  assert.equal(await check.cancel('http://127.0.0.1:' + server.address().port), 'ok')
  assert.equal(request.headers['user-agent'], 'client')
  assert.equal(request.headers['accept-language'], 'zh')
  assert.equal(request.headers.accept, 'text/plain')
})

// 受控端口分开交付两块和尾字段，脚本与原生和设备测试共用。
test('observeIsolateFetch', async t => {
  const replies = [Buffer.from('first').toString('base64'), Buffer.from('second').toString('base64'), [['X-End', 'done']]]
  const receipts = []
  const source = readFileSync(require.resolve('./audit/fetch-diagnostics.cjs'), 'utf8')
  const run = await sandbox({ 'test.cjs': source }, { seen: stage => { receipts.push(stage) } }, {
    fetchTransport(method, args, id) {
      if (method === 'fetchStream') {
        assert.equal(args[2]['user-agent'], 'node')
        return { url: args[0], stream: id, status: 200, statusText: 'OK', headers: [['content-type', 'text/event-stream']] }
      }
      assert.equal(method, 'fetchRead')
      assert.equal(args[1], true)
      return replies.shift()
    },
  })
  t.after(run.close)
  assert.equal(await run("require('./test.cjs')('http://local.test', host.seen)", true), 'ok')
  assert.deepEqual(receipts, ['sent', 'first'])
})

// 已经收到结束事件但用户尚未消费的正文仍可取消，取消不会给完成的请求追加错误事件。
test('abortBufferedResponse', async t => {
  const parts = [Buffer.from('sample').toString('base64'), []]
  const run = await sandbox({}, {}, {
    fetchTransport(method, args, id) {
      if (method === 'fetchStream') return { url: args[0], stream: id, status: 200, headers: [] }
      return parts.shift()
    },
  })
  t.after(run.close)
  const actual = await run(`
    const dc = require('node:diagnostics_channel')
    const end = Promise.withResolvers()
    const events = []
    for (const name of ['create', 'bodySent', 'headers', 'bodyChunkReceived', 'trailers', 'error']) {
      dc.subscribe('undici:request:' + name, () => {
        events.push(name)
        if (name === 'trailers') end.resolve()
      })
    }
    const controller = new AbortController()
    const response = await fetch('http://local.test', { signal: controller.signal })
    await end.promise
    controller.abort()
    await require('node:assert/strict').rejects(response.text(), { name: 'AbortError' })
    events
  `, true)
  assert.deepEqual(JSON.parse(actual), ['create', 'bodySent', 'headers', 'bodyChunkReceived', 'trailers'])
})
