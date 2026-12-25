import { join } from 'node:path'
import { run } from '../chat.mjs'
import { durableChat } from '../durable-chat.mjs'
import { refusal, replies } from './responses.mjs'

// 使用固定传输检查鉴权错误、流读取过程中取消和免密访问。不会请求外部网络。
export async function durableFailures(api) {
  const reply = replies[api.split('-')[1]]
  const original = globalThis.fetch
  const settings = { action: 'durable', model: 'fixture', api, baseUrl: 'https://example.invalid', prompt: 'Hello' }
  const results = {}
  try {
    for (const mode of ['refused', 'cancel', 'keyless']) {
      const controller = new AbortController()
      const input = { ...settings, apiKey: mode === 'keyless' ? '' : 'local-example' }
      globalThis.fetch = async (_, options) => {
        const headers = new Headers(options.headers)
        if (mode === 'keyless') results.authenticated = headers.has('authorization') || headers.has('x-api-key')
        if (mode === 'refused') return new Response(refusal, { status: 401, headers: { 'content-type': 'application/json' } })
        const body = new ReadableStream({
          start(stream) {
            stream.enqueue(new TextEncoder().encode(reply.first))
            if (mode === 'cancel') {
              options.signal.addEventListener('abort', () => {
                results.disconnected = true
                stream.error(Error('Cancelled'))
              }, { once: true })
            } else {
              stream.enqueue(new TextEncoder().encode(reply.last))
              stream.close()
            }
          },
        })
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      }
      const result = await run(input, event => {
        if (mode === 'cancel' && event.type === 'text') {
          results.partial = event.text
          controller.abort()
        }
      }, controller.signal)
      results[mode] = result.error ?? result.status
    }
  } finally {
    globalThis.fetch = original
  }
  return results
}

// 首轮在末段发送前确认首段到达。次轮切换内存目录，只根据第一轮快照恢复会话。
export async function durableExchange(api, baseUrl, directory, received) {
  const settings = { api, baseUrl, model: 'deepseek-flash', apiKey: 'local-fixture' }
  const updates = []
  const toolCalls = []
  const result = []
  let history = []
  for (const useTool of [false, true]) {
    const prompt = useTool ? '通过 Code Mode 计算 37 × 46' : '你好'
    let text = ''
    const input = { ...settings, directory: join(directory, useTool ? 'second' : 'first'), history, useTool, prompt }
    const reply = await durableChat(input, async event => {
      if (event.type === 'text') {
        if (!useTool && !text) await received(event.text)
        // 模拟 UI 回调晚于订阅停止，不能漏掉文本尾段或少记 Token。
        await new Promise(resolve => setTimeout(resolve, 15))
        text += event.text
        if (!useTool) updates.push(event.text)
      } else toolCalls.push(event)
    })
    history = reply.messages
    if (!history.length || JSON.stringify(history).includes(settings.apiKey)) throw Error('Invalid conversation snapshot')
    const { status, stop, tokens, codeCalls, nested, calls } = reply
    result.push({ status, stop, tokens, codeCalls, nested, calls, text })
  }
  return { updates, toolCalls, result }
}
