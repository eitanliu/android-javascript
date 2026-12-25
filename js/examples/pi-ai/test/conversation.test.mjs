import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { test } from 'node:test'
import { endpoint, listModels, run } from '../chat.mjs'
import { configuration } from '../live.mjs'
import { record } from './record.mjs'
import { refusal, replies, toolReplies } from './responses.mjs'

async function service(t, handle) {
  const server = createServer(handle)
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

function toolStream(name, args) {
  const chunk = (delta, finish_reason = null) => 'data: ' + JSON.stringify({
    id: 'chat_1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n'
  const partial = { index: 0, type: 'function', id: 'call_42', function: { name, arguments: args.slice(0, 4) } }
  return chunk({ role: 'assistant', tool_calls: [partial] }) +
    chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(4) } }] }) +
    chunk({}, 'tool_calls') + 'data: [DONE]\n\n'
}

// 开发机配置可以沿用旧字段，明确选择的模型优先。
test('configuration', () => {
  const sample = 'ai-domian=https\\://example.org/\nai-key=fixture\\=value\nai-model=default'
  assert.deepEqual(configuration(sample), {
    baseUrl: 'https://example.org/v1', apiKey: 'fixture=value', api: 'openai-completions', model: 'default',
  })
  assert.equal(configuration(sample.replace('domian', 'domain'), { model: 'custom' }).model, 'custom')
  assert.throws(() => configuration(sample + '\nai-domain=https://other.test'), /INVALID_ENDPOINT/)
  assert.equal(endpoint('https://example.org/proxy/v1/responses/', 'openai-responses'), 'https://example.org/proxy/v1')
  assert.equal(endpoint('https://example.org/v1/messages', 'anthropic-messages'), 'https://example.org')
  assert.throws(() => endpoint('https://name:secret@example.org', 'openai-completions'), /INVALID_ENDPOINT/)
})

// 服务在分段请求工具后，只有收到匹配的调用编号和本地结果才继续对话。
test('customModelToolRoundTrip', { timeout: 15000 }, async t => {
  const requests = []
  const host = await service(t, async (req, res) => {
    if (req.url === '/gateway/v1/models') {
      res.end(JSON.stringify({ data: [{ id: 'custom' }, { id: 'other' }, { id: 'custom' }] }))
      return
    }
    const payload = await json(req)
    requests.push({ payload, auth: req.headers.authorization, path: req.url })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (requests.length === 2) res.end(toolStream('multiply', '{"a":"14","b":3}'))
    else res.end(replies.completions.first + replies.completions.last)
  })
  const settings = {
    api: 'openai-completions', apiKey: 'local-fixture', model: 'custom',
    baseUrl: host + '/gateway/v1/chat/completions', prompt: 'first',
  }
  assert.deepEqual(await listModels(settings), ['custom', 'other'])
  const first = await run(settings, () => {})
  assert.equal(first.stop, 'stop')
  const events = []
  const second = await run({
    ...settings, prompt: 'second', history: first.messages, useTool: true,
  }, event => events.push(event))
  assert.equal(second.stop, 'stop')
  assert.equal(second.calls, 1)
  assert.equal(second.deltas, 2)
  assert.equal(first.messages.length, 2)
  assert.deepEqual(events[0], { type: 'tool', name: 'multiply', a: 14, b: 3, result: '42' })
  assert.equal(requests.length, 3)
  for (const req of requests) {
    assert.equal(req.path, '/gateway/v1/chat/completions')
    assert.equal(req.auth, 'Bearer local-fixture')
    assert.equal(req.payload.stream, true)
    assert.equal(req.payload.model, 'custom')
  }
  assert.equal(requests[0].payload.tools, undefined)
  assert.equal(requests[1].payload.tools[0].function.name, 'multiply')
  const messages = requests[2].payload.messages
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'user', 'assistant', 'tool'])
  assert.equal(messages.at(-1).tool_call_id, messages.at(-2).tool_calls[0].id)
  assert.equal(messages.at(-1).content, '42')
})

for (const api of Object.keys(toolReplies)) {
  // 按真实 SDK 的协议格式核对历史、增量参数、工具关联、结果和两次推理的合计用量。
  test('toolConversation ' + api, { timeout: 15000 }, async () => {
    const { requests, result } = await record(api)
    assert.deepEqual(result, {
      events: [
        { type: 'text', text: 'Pi ' }, { type: 'text', text: '你好' },
        { type: 'tool', name: 'multiply', a: 37, b: 46, result: '1702' },
        { type: 'text', text: '17' }, { type: 'text', text: '02' },
      ],
      first: { calls: 0, deltas: 2, tokens: 8, stop: 'stop' },
      second: { calls: 1, deltas: 2, tokens: 16, stop: 'stop' },
    })
    assert.equal(requests.length, 3)
    for (const { method, path, body } of requests) {
      assert.equal(method, 'POST')
      assert.equal(path, toolReplies[api][0].path)
      assert.equal(body.stream, true)
      assert.equal(body.model, 'deepseek-flash')
    }
    const [first, second, third] = requests.map(request => request.body)
    assert.equal(first.tools, undefined)
    assert.equal(second.tools[0].name, 'multiply')
    assert.deepEqual(third.tools, second.tools)
    if (api === 'openai-responses') {
      assert.deepEqual(third.input.slice(0, 3), second.input)
      const [call, answer] = third.input.slice(3)
      assert.equal(call.type, 'function_call')
      assert.deepEqual(JSON.parse(call.arguments), { a: 37, b: 46 })
      assert.equal(call.call_id, 'call_1')
      assert.deepEqual(answer, { type: 'function_call_output', call_id: call.call_id, output: '1702' })
    } else {
      assert.deepEqual(third.messages.slice(0, 2), second.messages.slice(0, 2))
      const [call, answer] = third.messages.slice(3).map(message => message.content[0])
      assert.equal(call.type, 'tool_use')
      assert.deepEqual(call.input, { a: 37, b: 46 })
      assert.equal(call.id, 'tool_1')
      assert.equal(answer.type, 'tool_result')
      assert.equal(answer.tool_use_id, call.id)
      assert.equal(answer.content, '1702')
    }
  })
}

// 不需要凭据的服务不会收到占位密钥，错误响应不会把远端正文带回界面。
for (const api of ['openai-completions', 'openai-responses', 'anthropic-messages']) {
  test('customEndpoint ' + api, { timeout: 10000 }, async t => {
    const requests = []
    const baseUrl = await service(t, (req, res) => {
      req.resume()
      requests.push(req.headers)
      if (requests.length === 1) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(refusal)
      } else {
        const reply = replies[api.split('-')[1]]
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(reply.first + reply.last)
      }
    })
    const settings = { baseUrl, api, apiKey: '', model: 'custom', prompt: 'test' }
    assert.deepEqual(await run(settings, () => {}), { error: 'HTTP_401' })
    assert.equal((await run(settings, () => {})).stop, 'stop')
    assert.equal(requests.length, 2)
    for (const headers of requests) {
      assert.equal(headers.authorization, undefined)
      assert.equal(headers['x-api-key'], undefined)
    }
  })
}

// 未知工具和不合法参数都不得执行或回传，失败回合不返回更新后的消息列表。
test('rejectUnexpectedTool', { timeout: 10000 }, async t => {
  let calls = 0
  const baseUrl = await service(t, (req, res) => {
    req.resume()
    calls++
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(toolStream(calls === 1 ? 'other' : 'multiply', '{"a":"bad"}'))
  })
  const settings = { baseUrl, api: 'openai-completions', apiKey: 'local-fixture', model: 'custom', prompt: 'test', useTool: true }
  const events = []
  assert.deepEqual(await run(settings, event => events.push(event)), { error: 'UNKNOWN_TOOL' })
  assert.deepEqual(await run(settings, event => events.push(event)), { error: 'INVALID_TOOL_ARGUMENTS' })
  assert.deepEqual(events, [])
  assert.equal(calls, 2)
})
