import { createModels, createProvider, validateToolCall } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'

const implementations = {
  'openai-completions': openAICompletionsApi,
  'openai-responses': openAIResponsesApi,
  'anthropic-messages': anthropicMessagesApi,
}

const multiply = {
  name: 'multiply',
  description: 'Compute the product of two numbers and return the result.',
  parameters: {
    type: 'object',
    required: ['a', 'b'],
    properties: { a: { type: 'number' }, b: { type: 'number' } },
    additionalProperties: false,
  },
}

function networkError(error) {
  const code = error?.cause?.code ?? error?.code
  if (code === 'ENOTFOUND') return 'DNS_ERROR'
  if (code === 'ETIMEDOUT') return 'TIMEOUT'
  if (code === 'EACCES') return 'ORIGIN_DENIED'
  if (['EHOSTUNREACH', 'ECONNREFUSED', 'ECONNRESET'].includes(code)) return 'CONNECTION_ERROR'
  if (/^ERR_(TLS|SSL)_/.test(code)) return 'TLS_ERROR'
  return 'NETWORK_ERROR'
}

export function endpoint(baseUrl, api) {
  const url = new URL(baseUrl.trim())
  if (!Object.hasOwn(implementations, api) || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash) throw Error('INVALID_ENDPOINT')
  let path = url.pathname.replace(/\/+$/, '')
  if (api === 'anthropic-messages') path = path.replace(/\/v1(?:\/messages)?$/, '')
  else path = path.replace(/\/(?:chat\/completions|responses)$/, '') || '/v1'
  return url.origin + path
}

export async function listModels({ baseUrl, api, apiKey }, signal) {
  const anthropic = api === 'anthropic-messages'
  const url = endpoint(baseUrl, api) + (anthropic ? '/v1/models' : '/models')
  const headers = { Accept: 'application/json' }
  if (anthropic) headers['anthropic-version'] = '2023-06-01'
  if (apiKey) headers[anthropic ? 'x-api-key' : 'Authorization'] = anthropic ? apiKey : 'Bearer ' + apiKey
  const response = await fetch(url, { headers, signal, redirect: 'manual' })
  if (!response.ok) {
    await response.body?.cancel()
    throw Error('HTTP_' + response.status)
  }
  const { data } = await response.json().catch(() => { throw Error('INVALID_MODELS') })
  if (!Array.isArray(data)) throw Error('INVALID_MODELS')
  const ids = data.map(entry => entry?.id).filter(id =>
    typeof id === 'string' && id.trim() && id !== apiKey)
  return [...new Set(ids)].sort()
}

export function provider(settings) {
  const { api, model: id } = settings
  const baseUrl = endpoint(settings.baseUrl, api)
  const models = createModels()
  const model = {
    id, name: id, api, provider: 'custom', baseUrl, input: ['text'], reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // Messages 请求必须给出 max_tokens。OpenAI 兼容接口沿用服务自己的输出设置。
    maxTokens: api === 'anthropic-messages' ? 4096 : undefined,
    compat: api === 'openai-completions' ? { supportsStore: false } : undefined,
  }
  models.setProvider(createProvider({
    id: model.provider, baseUrl, models: [model], api: implementations[api](),
    auth: {
      apiKey: {
        name: 'API Key',
        resolve: async () => ({
          auth: settings.apiKey
            ? { apiKey: settings.apiKey }
            : { apiKey: 'keyless', headers: { Authorization: null, 'X-Api-Key': null } },
        }),
      },
    },
  }))
  return { models, model }
}

function toolResult(call) {
  const { a, b } = validateToolCall([multiply], call)
  const product = a * b
  if (!Number.isFinite(product)) throw Error('INVALID_TOOL_ARGUMENTS')
  return { name: multiply.name, a, b, result: String(product) }
}

// 每个用户回合保留完整的助手消息和工具关联编号。只有成功结束后，调用方才把本回合并入历史。
export async function chat(settings, notify, signal) {
  const { apiKey, prompt, history = [], useTool } = settings
  const { model, models } = provider(settings)
  const messages = [...history, { role: 'user', content: prompt, timestamp: Date.now() }]
  const tools = useTool ? [multiply] : []
  let calls = 0
  let deltas = 0
  let tokens = 0
  while (true) {
    signal?.throwIfAborted()
    let status
    const stream = models.stream(model, { messages, tools }, {
      // 免密服务通过 SDK 的空请求头配置移除认证信息。直接使用运行环境的 fetch。
      apiKey: apiKey || 'keyless',
      headers: apiKey ? undefined : { Authorization: null, 'X-Api-Key': null },
      onResponse: response => { status = response.status },
      signal, maxRetries: 0,
    })
    for await (const event of stream) {
      if (event.type === 'text_delta' && event.delta) {
        deltas++
        await notify({ type: 'text', text: event.delta })
      }
    }
    const reply = await stream.result()
    if (reply.stopReason === 'aborted') throw Error('ABORTED')
    if (reply.stopReason === 'error') {
      throw Error(status && status >= 300 ? 'HTTP_' + status : status ? 'STREAM_ERROR' : 'NETWORK_ERROR')
    }
    tokens += reply.usage.totalTokens
    messages.push(reply)
    const pending = reply.content.filter(block => block.type === 'toolCall')
    if (!pending.length) {
      if (reply.stopReason === 'toolUse') throw Error('INCOMPLETE_TOOL_CALL')
      return { messages, calls, deltas, tokens, stop: reply.stopReason }
    }
    for (const call of pending) {
      if (!useTool || call.name !== multiply.name || !call.id) throw Error('UNKNOWN_TOOL')
      let tool
      try {
        tool = toolResult(call)
      } catch {
        throw Error('INVALID_TOOL_ARGUMENTS')
      }
      calls++
      await notify({ type: 'tool', ...tool })
      messages.push({
        role: 'toolResult', toolCallId: call.id, toolName: tool.name, isError: false,
        content: [{ type: 'text', text: tool.result }], timestamp: Date.now(),
      })
    }
  }
}

// 只向界面交付稳定的失败类型。供应商原始错误可能包含请求头或服务配置。
export async function run(settings, notify, signal) {
  try {
    if (settings.action === 'models') return { models: await listModels(settings, signal) }
    if (settings.action === 'durable') {
      const { durableChat } = await import('./durable-chat.mjs')
      return await durableChat(settings, notify, signal)
    }
    return await chat(settings, notify, signal)
  } catch (error) {
    if (signal?.aborted) return { error: 'ABORTED' }
    const code = error?.message
    if (/^HTTP_\d{3}$/.test(code) || [
      'INVALID_ENDPOINT', 'INVALID_MODELS', 'UNKNOWN_TOOL', 'INVALID_TOOL_ARGUMENTS', 'INCOMPLETE_TOOL_CALL',
      'NETWORK_ERROR', 'STREAM_ERROR', 'ABORTED', 'DNS_ERROR', 'CONNECTION_ERROR', 'TLS_ERROR', 'TIMEOUT', 'ORIGIN_DENIED',
    ].includes(code)) return { error: code }
    return { error: networkError(error) }
  }
}
