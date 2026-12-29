import { randomUUID } from 'node:crypto'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { resolve } from 'node:path'

const apiKeyEnv = 'DEEPSEEK_API_KEY'

function profile(ctx, api) {
  const messages = api === 'anthropic-messages'
  const ns = messages ? 'llm-deepseek' : 'llm-pi-ai'
  const settings = ctx.settings.describe({ redactSecrets: true }).find(item => item.ns === ns)?.user
  return messages ? settings : settings?.providers?.project
}

// 先为默认路由设置项目端点，再把密钥交给官方凭据服务。配置和推理在两次启动中完成。
globalThis.saveDshConnection = async function saveDshConnection(ctx, { api, baseUrl, apiKey, model }) {
  const route = { apiKeyEnv, baseURL: baseUrl, retryPolicy: { mode: 'normal', maxRetries: 0 } }
  const messages = api === 'anthropic-messages'
  const provider = messages ? 'deepseek-official' : 'project'
  await ctx.settings.update('llm-deepseek', { ...route, thinking: 'disabled' })
  if (!messages) {
    await ctx.settings.update('llm-pi-ai', {
      providers: { [provider]: { ...route, api, models: [{ id: model }] } },
    })
  }
  if (profile(ctx, 'anthropic-messages')?.baseURL !== baseUrl || profile(ctx, api)?.baseURL !== baseUrl) {
    throw Error('WRONG_ROUTE')
  }
  await ctx.credentials.set(apiKeyEnv, apiKey)
  await ctx.agentDefaultModel.saveSelection({ provider, model })
}

function textOf(message) {
  return message.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

// 只观察对应推理端点的 POST，不记录地址、请求头或正文。网络分块和模型文本增量分别计数。
function observeRequests({ api, baseUrl }) {
  const target = new URL(baseUrl + (api === 'anthropic-messages' ? '/v1/messages' : '/responses'))
  const events = ['create', 'bodySent', 'headers', 'bodyChunkReceived', 'error'].map(name => 'undici:request:' + name)
  const requests = []
  const traces = new WeakMap()
  const observe = ({ request, response, error }, name) => {
    if (request.method !== 'POST' || String(request.origin) !== target.origin || request.path !== target.pathname) return
    if (name === 'undici:request:create') {
      const state = { sent: false, status: 0, chunks: 0 }
      requests.push(state)
      traces.set(request, state)
    }
    const state = traces.get(request)
    if (!state) return
    if (name === 'undici:request:bodySent') state.sent = true
    if (response) state.status = response.statusCode
    if (name === 'undici:request:bodyChunkReceived') state.chunks++
    if (error?.name === 'AbortError') state.cancelled = true
    else if (error) state.error = /^[A-Z_0-9]+$/.test(error.code) ? error.code : 'NETWORK'
  }
  for (const name of events) subscribe(name, observe)
  return { requests, close: () => events.forEach(name => unsubscribe(name, observe)) }
}

// 只统计会话在完成前发布的实时帧。结束后再和正式回复、工具回执逐一比对。
async function turn(ctx, sessionId, selection, prompt, expected, tool) {
  const messages = []
  const calls = []
  const results = []
  const deltas = []
  const finishes = []
  let end
  let ordered = true
  let index = 0
  const offFrame = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (agent.id !== sessionId) return
    if (frame.type === 'start') index = 0
    if (frame.type !== 'chunk') return
    ordered &&= frame.index === index++ && !end
    const chunk = frame.chunk
    if (chunk.type === 'text-delta' && chunk.text) deltas.push(chunk.text)
    if (chunk.type === 'finish') finishes.push(chunk.reason.kind)
  })
  const offEvent = ctx.on('session/event', (session, { type, data }) => {
    if (session.id !== sessionId) return
    if (type === 'assistant/message') messages.push(data.message)
    if (type === 'tool/call') calls.push(data)
    if (type === 'tool/result') results.push(data.message)
    if (type === 'turn/end') end = data.reason
  })
  try {
    const requestId = randomUUID()
    const { accepted } = await ctx.sessionController.prompt({
      sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: prompt }],
    }, new AbortController().signal)
    if (!accepted) throw Error('PROMPT_REJECTED')
    await ctx.agents.get(sessionId).whenIdle()
  } finally {
    offFrame()
    offEvent()
  }
  if (end?.kind !== 'completed') {
    const code = end?.error?.code
    throw Error(/^[A-Z_0-9]+$/.test(code) ? 'TURN_' + code : 'TURN_FAILED')
  }
  if (!ordered || finishes.join() !== (tool ? 'tool-calls,stop' : 'stop')) throw Error('UNEXPECTED_STREAM')
  if (messages.length !== finishes.length || messages.some(({ source }) =>
    source.model !== selection.model || source.provider !== selection.provider)) throw Error('WRONG_MODEL')
  if (calls.length !== Number(tool) || results.length !== calls.length) throw Error('TOOL_COUNT')
  if (tool) {
    const [call] = calls
    const [receipt] = results
    const block = messages[0].content.find(item => item.type === 'tool-call')
    if (call.name !== 'read' || !call.callId || call.callId !== block?.id ||
        receipt.toolCallId !== call.callId || receipt.isError || !textOf(receipt).includes(expected)) {
      throw Error('TOOL_RECEIPT')
    }
  }
  const text = deltas.join('')
  if (text !== messages.map(textOf).join('')) throw Error('STREAM_MISMATCH')
  if (text.trim() !== expected) throw Error(tool ? 'WRONG_TOOL_ANSWER' : 'WRONG_TEXT')
  if (!tool && deltas.length < 2) throw Error('NO_INTERMEDIATE_TEXT')
  return { deltas: deltas.length, characters: text.length, finishes, calls: calls.length, receipts: results.length }
}

globalThis.verifyDshConversation = async function verifyDshConversation(ctx, api, cwd, paragraph, proof) {
  const { provider, model } = ctx.agentDefaultModel.currentSelection()
  const selection = { provider, model }
  const saved = profile(ctx, api)
  const credential = await ctx.credentials.describe(apiKeyEnv)
  if (!credential.configured || credential.source !== 'file') throw Error('NO_SAVED_KEY')
  const messages = api === 'anthropic-messages'
  if (model !== 'deepseek-flash' || provider !== (messages ? 'deepseek-official' : 'project') ||
      !saved?.baseURL || (!messages && saved.api !== api)) throw Error('PROFILE_NOT_RESTORED')
  const { sessionId } = await ctx.sessionController.create({ cwd })
  // 固定标题，避免自动生成标题额外请求模型。只允许读取本次临时工作区的指定文件。
  await ctx.sessionController.rename({ sessionId, title: 'DSH test' })
  let reads = 0
  const offTool = ctx.on('tools/pre-execute', async (call, next) => {
    if (call.agent?.id !== sessionId || call.name !== 'read' ||
        resolve(cwd, call.arguments.file_path) !== resolve(cwd, 'proof.txt')) return { kind: 'cancel' }
    reads++
    return next()
  })
  const { requests, close } = observeRequests({ api, baseUrl: saved.baseURL })
  try {
    const stream = await turn(ctx, sessionId, selection,
      'Do not use any tools. Copy this paragraph exactly, without quotation marks or comments: ' + paragraph,
      paragraph, false)
    const tool = await turn(ctx, sessionId, selection,
      'Use the read tool exactly once with file_path "proof.txt" in the current folder. ' +
      'Reply with only the digits in it. Do not use any other tools.', proof, true)
    if (reads !== 1) throw Error('READ_COUNT')
    await ctx.sessionPersistence.flush()
    if (requests.length !== 3 || requests.some(item => !item.sent || item.status !== 200 || !item.chunks)) {
      throw Error('HTTP_EXCHANGE')
    }
    return { api, ...selection, credential: credential.source, stream, tool, requests }
  } catch (error) {
    const failure = requests.find(item => item.error)
    if (failure) throw Error((failure.sent ? 'AFTER_BODY_' : 'BEFORE_BODY_') + failure.error)
    throw error
  } finally {
    close()
    offTool()
  }
}
