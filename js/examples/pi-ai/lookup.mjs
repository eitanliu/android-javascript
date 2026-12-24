import {
  createModels, fauxAssistantMessage, fauxToolCall, PI_AI_VERSION, validateToolCall,
} from '@earendil-works/pi-ai'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'

const tool = {
  name: 'lookup_model',
  description: 'Read one model from the local Pi AI catalog',
  parameters: {
    type: 'object',
    properties: { provider: { type: 'string' }, id: { type: 'string' } },
    required: ['provider', 'id'],
  },
}

// 只在独立的本地提供程序中生成回复。工具查询原包中的模型目录，不会对目录中的供应商发起请求。
export async function lookup(local, provider, id) {
  const models = createModels()
  models.setProvider(local.provider)
  const model = local.getModel()
  const context = {
    messages: [{ role: 'user', content: provider + '/' + id, timestamp: Date.now() }],
    tools: [tool],
  }
  local.setResponses([
    fauxAssistantMessage(fauxToolCall(tool.name, { provider, id }), { stopReason: 'toolUse' }),
  ])
  const first = await models.complete(model, context)
  if (first.stopReason !== 'toolUse') throw Error(first.errorMessage ?? first.stopReason)
  const call = first.content.find(block => block.type === 'toolCall')
  const args = validateToolCall(context.tools, call)
  const entry = builtinModels().getModel(args.provider, args.id)
  if (!entry) throw Error('Unknown model ' + args.provider + '/' + args.id)
  const description = [entry.id, entry.api + ' · ' + entry.contextWindow + ' tokens'].join('\n')
  context.messages.push(first, {
    role: 'toolResult', toolCallId: call.id, toolName: call.name, isError: false,
    content: [{ type: 'text', text: description }], timestamp: Date.now(),
  })
  local.setResponses([fauxAssistantMessage(description)])
  const stream = models.stream(model, context)
  let text = ''
  for await (const event of stream) {
    if (event.type === 'text_delta') text += event.delta
  }
  const result = await stream.result()
  if (result.stopReason !== 'stop') throw Error(result.errorMessage ?? result.stopReason)
  if (text !== description) throw Error('Incomplete text stream')
  const header = ['Pi AI ' + PI_AI_VERSION, model.provider, result.stopReason].join(' · ')
  return header + '\n' + call.name + ' → ' + text
}
