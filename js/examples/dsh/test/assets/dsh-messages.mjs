import { createServer } from 'node:http'
import { once } from 'node:events'

// 仅在测试配置中使用临时凭据和回环服务，模型调用、认证和流的解析均由官方插件完成。
globalThis.openDshMessages = async function openDshMessages(ctx, proof) {
  let requests = 0
  let correct = false
  let requested = false
  let verified = false
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests++
    correct ||= request.method === 'POST' && request.url === '/anthropic/v1/messages' &&
      request.headers['x-api-key'] === 'local-dsh-test' && body.stream && body.model === 'deepseek-flash' &&
      JSON.stringify(body.messages).includes('sample prompt')
    const read = proof && !requested && body.tools?.some(tool => tool.name === 'read')
    if (proof && requested) {
      verified ||= body.messages.some(message => Array.isArray(message.content) && message.content.some(item =>
        item.type === 'tool_result' && item.tool_use_id === 'read-proof' && !item.is_error &&
        JSON.stringify(item.content).includes(proof)))
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (type, data = {}) => response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
    send('message_start', { message: {
      id: 'local', role: 'assistant', type: 'message', model: body.model, content: [],
      usage: { input_tokens: 3, output_tokens: 0 },
    } })
    if (read) {
      requested = true
      send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'read-proof', name: 'read', input: {} } })
      send('content_block_delta', { index: 0, delta: {
        type: 'input_json_delta', partial_json: JSON.stringify({ file_path: 'proof.txt' }),
      } })
    } else {
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hello ' } })
      await new Promise(resolve => setTimeout(resolve, 100))
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'DSH' } })
    }
    send('content_block_stop', { index: 0 })
    send('message_delta', { delta: { stop_reason: read ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 2 } })
    send('message_stop')
    response.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseURL = 'http://127.0.0.1:' + server.address().port + '/anthropic'
  const apiKeyEnv = 'DSH_LOCAL_TEST_KEY'
  try {
    await ctx.settings.update('llm-deepseek', { baseURL, apiKeyEnv })
    const provider = ctx.settings.describe().find(item => item.ns === 'llm-deepseek')
    if (provider?.value.baseURL !== baseURL) throw Error('Loopback provider was not selected')
    await ctx.credentials.set(apiKeyEnv, 'local-dsh-test')
  } catch (error) {
    server.close()
    throw error
  }
  return {
    status: () => [requests, correct],
    tool: () => [requested, verified],
    async close() {
      server.close()
      await ctx.credentials.unset(apiKeyEnv)
      await ctx.settings.replace('llm-deepseek', {})
    },
  }
}

globalThis.verifyDshMessages = async function verifyDshMessages(ctx) {
  const peer = await globalThis.openDshMessages(ctx)
  try {
    const text = []
    let finished = false
    for await (const chunk of ctx.llm.stream({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'sample prompt' }] }],
      signal: AbortSignal.timeout(20000),
    })) {
      if (chunk.type === 'text-delta') text.push(chunk.text)
      if (chunk.type === 'finish') finished = true
    }
    return [...peer.status(), text, finished]
  } finally {
    await peer.close()
  }
}
