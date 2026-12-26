import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import { AssistantEntry, createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable'
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node'

// 可编辑示例使用本地回显，不读取联网配置。测试可以传入已配置的官方模型目录。
function offline() {
  const models = createModels()
  const local = fauxProvider()
  models.setProvider(local.provider)
  local.setResponses([({ messages }) => fauxAssistantMessage('Echo · ' + messages.at(-1).content)])
  const model = local.getModel()
  return { models, model: { provider: model.provider, modelId: model.id } }
}

export async function quickStart(content, { models, model } = offline(), directory) {
  const storage = directory ? await openNodeJsonlStorage(directory, context, { fsync: true }) : new MemoryStorage()
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, context)
  try {
    const root = await harness.root(context, { agent: { model } })
    const submission = await root.submit({ type: 'input', content }, context)
    const settled = await submission.wait(context)
    if (settled.status !== 'done' || settled.type !== 'input') throw Error('Submission ' + settled.status)
    const answer = await root.commit(tx => tx.entry(AssistantEntry, settled.answer), context)
    const message = answer.model[0]
    return {
      status: settled.status, role: message.role,
      text: message.content.filter(item => item.type === 'text').map(item => item.text).join(''),
    }
  } finally {
    await harness.close(context)
  }
}
