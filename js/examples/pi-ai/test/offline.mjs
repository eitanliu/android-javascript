import assert from 'node:assert/strict'
import {
  PI_AI_VERSION, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall,
  formatUserAgent, uuidv7, validateToolCall,
} from '@earendil-works/pi-ai'
import { builtinModels, getBuiltinModel } from '@earendil-works/pi-ai/providers/all'
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai'
import { lookup } from '../lookup.mjs'

// 原生 Node、隔离环境及 Android 均运行原包的同一套断言。
export async function offline() {
  const catalog = builtinModels()
  const selected = catalog.getModel('openai', 'gpt-4o-mini')
  assert.equal(selected.api, 'openai-responses')
  assert.deepEqual(selected, getBuiltinModel(selected.provider, selected.id))
  assert.equal((await import('@earendil-works/pi-ai/models')).createModels, createModels)
  assert.equal((await import('@earendil-works/pi-ai/providers/faux')).fauxProvider, fauxProvider)
  assert.match(uuidv7(), /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  const platform = process.versions.node ? process.platform + '; node/' + process.version + '; ' + process.arch : 'browser'
  assert.equal(formatUserAgent(), 'pi/' + PI_AI_VERSION + ' (' + platform + ') pi-ai')

  // 仅从独立的测试上下文解析凭据，原生端也不读取本机环境或用户的配置。
  const auth = createModels({
    authContext: {
      env: async key => key === 'OPENAI_API_KEY' ? 'local-fixture' : undefined,
      fileExists: async () => false,
    },
  })
  auth.setProvider(openaiProvider())
  const resolved = await auth.getAuth(selected)
  assert.equal(resolved.source, 'OPENAI_API_KEY')
  assert.equal(resolved.auth.apiKey, 'local-fixture')
  const available = await auth.getAvailable()
  assert.equal(available.length, auth.getModels().length)
  const missing = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } })
  missing.setProvider(openaiProvider())
  assert.equal(await missing.getAuth('openai'), undefined)
  assert.deepEqual(await missing.getAvailable(), [])

  const local = fauxProvider()
  const output = await lookup(local, selected.provider, selected.id)
  assert.equal(local.state.callCount, 2)
  assert.match(output, /faux · stop\nlookup_model → gpt-4o-mini\nopenai-responses · 128000 tokens$/)
  await assert.rejects(lookup(fauxProvider(), 'openai', 'missing-model'), /Unknown model/)

  const tools = [{
    name: 'sum', description: 'Add two numbers',
    parameters: {
      type: 'object', required: ['a', 'b'],
      properties: { a: { type: 'integer' }, b: { type: 'integer' } },
    },
  }]
  const models = createModels()
  models.setProvider(local.provider)
  const model = local.getModel()
  const context = { tools, messages: [{ role: 'user', content: '19 + 23', timestamp: 1 }] }
  local.setResponses([fauxAssistantMessage(fauxToolCall('sum', { a: '19', b: 23 }), { stopReason: 'toolUse' })])
  const aborted = await models.complete(model, context, { signal: AbortSignal.abort() })
  assert.equal(aborted.stopReason, 'aborted')
  assert.equal(local.getPendingResponseCount(), 1)
  const stream = models.streamSimple(model, context)
  const events = []
  let argumentsText = ''
  for await (const event of stream) {
    if (event.type === 'toolcall_delta') argumentsText += event.delta
    if (events.at(-1) !== event.type) events.push(event.type)
  }
  const result = await stream.result()
  assert.deepEqual(events, ['start', 'toolcall_start', 'toolcall_delta', 'toolcall_end', 'done'])
  assert.equal(result.stopReason, 'toolUse')
  const call = result.content[0]
  assert.deepEqual(JSON.parse(argumentsText), call.arguments)
  const { a, b } = validateToolCall(tools, call)
  assert.equal(a + b, 42)
  assert.equal(call.arguments.a, '19')
  assert.throws(() => validateToolCall(tools, fauxToolCall('sum', { a: 1 })), /Validation failed/)
  const empty = await models.completeSimple(model, context)
  assert.equal(empty.stopReason, 'error')
  assert.equal(empty.errorMessage, 'No more faux responses queued')
  return {
    output, providers: catalog.getProviders().length, chat: catalog.getModels().length,
    images: catalog.getModelsOfType('image').length, classifiers: catalog.getModelsOfType('classifier').length,
    available: available.length, events, total: a + b, cancelled: aborted.stopReason, empty: empty.stopReason,
  }
}
