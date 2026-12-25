import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import { chat } from '../chat.mjs'

const cases = {
  responses: ['openai', 'gpt-4o-mini'],
  completions: ['groq', 'openai/gpt-oss-20b'],
  messages: ['anthropic', 'claude-haiku-4-5'],
}

// 使用官方提供程序及其延迟加载的 SDK。测试端点只在回环地址上收发，无需任何真实凭据。
export async function exchange(name, origin, received, cancel = false) {
  const models = builtinModels()
  const source = models.getModel(...cases[name])
  const model = { ...source, baseUrl: origin + (name === 'messages' ? '' : '/v1') }
  const context = { messages: [{ role: 'user', content: '你好', timestamp: 1 }] }
  const controller = new AbortController()
  const stream = models.stream(model, context, {
    apiKey: 'local-fixture', maxRetries: 0, signal: controller.signal,
    transformHeaders: headers => ({ ...headers, 'X-Test-Provider': name }),
  })
  const events = []
  const deltas = []
  for await (const event of stream) {
    events.push(event.type)
    if (event.type !== 'text_delta') continue
    deltas.push(event.delta)
    if (deltas.length === 1) {
      if (cancel) controller.abort()
      await received(event.delta)
    }
  }
  const result = await stream.result()
  return {
    events, deltas, stop: result.stopReason,
    ...(result.content[0]?.type === 'text' ? { text: result.content[0].text } : {}),
    usage: [result.usage.input, result.usage.output, result.usage.totalTokens],
    ...(result.stopReason === 'error' ? { error: result.errorMessage } : {}),
  }
}

// 用相同的模型和历史跑完三次请求，排除时间戳等非协议字段，只比较客户端实际交付的结果。
export async function toolConversation(api, baseUrl) {
  const settings = { api, baseUrl, model: 'deepseek-flash', apiKey: 'local-fixture' }
  const events = []
  const record = event => events.push(event)
  const first = await chat({ ...settings, prompt: '你好' }, record)
  const second = await chat({
    ...settings, prompt: '调用 multiply 计算 37 × 46', history: first.messages, useTool: true,
  }, record)
  const summary = ({ calls, deltas, tokens, stop }) => ({ calls, deltas, tokens, stop })
  return { events, first: summary(first), second: summary(second) }
}
