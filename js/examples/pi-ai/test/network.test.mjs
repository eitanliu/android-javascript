import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { test } from 'node:test'
import { PI_AI_VERSION } from '@earendil-works/pi-ai'
import { exchange } from './exchange.mjs'
import { durableReplies, expected, refusal, replies } from './responses.mjs'
import { record } from './record.mjs'
import { durableFailures } from './durable-exchange.mjs'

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

for (const api of Object.keys(durableReplies)) {
  // 请求取消必须传到流，免密请求不带认证头，失败后可以继续使用新的 Harness。
  test('durableFailures ' + api, { timeout: 15000 }, async () => {
    assert.deepEqual(await durableFailures(api), {
      refused: 'HTTP_401', partial: 'Pi ', cancel: 'ABORTED', disconnected: true,
      authenticated: false, keyless: 'done',
    })
  })

  // 第一段回调解锁服务端的末段。通过真实工具记录和第三次请求证明模型收到了嵌套工具结果。
  test('durableChat ' + api, { timeout: 20000 }, async () => {
    const { requests, result } = await record(api, true)
    assert.equal(requests.length, 3)
    for (const { body } of requests) assert.equal(body.stream, true)
    const tools = requests[1].body.tools.map(tool => tool.name ?? tool.function.name)
    assert.deepEqual(tools, ['codemode'])
    assert.ok(JSON.stringify(requests[1].body).includes('Pi 你好'))
    assert.ok(JSON.stringify(requests[2].body).includes('1702'))
    if (api === 'openai-responses') {
      const keys = requests.map(({ body }) => body.prompt_cache_key)
      assert.ok(keys[0] && new Set(keys).size === 1)
    }
    assert.deepEqual(result, {
      updates: ['Pi ', '你好'],
      toolCalls: [{ type: 'tool', name: 'multiply', a: 37, b: 46, result: '1702' }],
      result: [
        { status: 'done', stop: 'stop', tokens: 8, codeCalls: 0, nested: 0, calls: 0, text: 'Pi 你好' },
        { status: 'done', stop: 'stop', tokens: 16, codeCalls: 1, nested: 1, calls: 1, text: '1702' },
      ],
    })
  })
}
