import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { test } from 'node:test'
import { PI_AI_VERSION } from '@earendil-works/pi-ai'
import { exchange } from './exchange.mjs'
import { expected, refusal, replies } from './responses.mjs'

async function check(t, name, mode) {
  const reply = replies[name]
  const server = createServer()
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const first = Promise.withResolvers()
  const request = once(server, 'request').then(async ([req, res]) => {
    const body = await json(req)
    assert.equal(req.url, reply.path)
    assert.equal(req.method, 'POST')
    assert.equal(req.headers['x-test-provider'], name)
    const platform = [process.platform, 'node/' + process.version, process.arch].join('; ')
    assert.equal(req.headers['user-agent'], 'pi/' + PI_AI_VERSION + ' (' + platform + ')')
    assert.equal(body.stream, true)
    assert.ok(JSON.stringify(body).includes('你好'))
    if (name === 'messages') assert.equal(req.headers['x-api-key'], 'local-fixture')
    else assert.equal(req.headers.authorization, 'Bearer local-fixture')
    if (mode === 'refused') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(refusal)
    } else {
      const closed = once(res, 'close')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const content = Buffer.from(reply.first + reply.last)
      const split = content.indexOf('你') + 1
      res.write(content.subarray(0, split))
      assert.equal(await first.promise, 'Pi ')
      if (mode === 'cancel') await closed
      else res.end(content.subarray(split))
    }
  })
  const [actual] = await Promise.all([exchange(name, origin, first.resolve, mode === 'cancel'), request])
  assert.deepEqual(actual, expected[name][mode])
}

for (const name of Object.keys(replies)) {
  for (const mode of Object.keys(expected[name])) {
    // 同一回环协议样本也交给设备端 SDK，比对完成、主动取消和鉴权失败。
    test(mode + ' ' + name, { timeout: 15000 }, t => check(t, name, mode))
  }
}
