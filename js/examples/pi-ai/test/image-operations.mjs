import { openAsBlob } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'

const settings = { apiKey: 'local-fixture', maxRetries: 0 }
const generators = [
  ['openrouter', 'openai/gpt-image-2'],
  ['openrouter', 'google/gemini-2.5-flash-image'],
  ['radius', 'flux-3-1-image'],
]
const vision = [
  ['openai', 'gpt-4o-mini'],
  ['groq', 'qwen/qwen3.8-27b'],
  ['anthropic', 'claude-haiku-4-5'],
]

export async function imageFile(path, mimeType) {
  const blob = await openAsBlob(path, { type: mimeType })
  return { type: 'image', data: (await buffer(blob.stream())).toString('base64'), mimeType: blob.type }
}

export async function saveImage(file, image) {
  const response = await fetch('data:' + image.mimeType + ';base64,' + image.data)
  await writeFile(file, response.body)
  return imageFile(file, image.mimeType)
}

async function readImages(models, origin, pictures) {
  const results = []
  for (const [provider, id] of vision) {
    const source = models.getModel(provider, id)
    const model = { ...source, baseUrl: origin + (provider === 'anthropic' ? '' : '/v1') }
    const content = [{ type: 'text', text: '按顺序描述两张图片。' }, ...pictures]
    const stream = models.stream(model, { messages: [{ role: 'user', content, timestamp: 1 }] }, settings)
    const deltas = []
    for await (const event of stream) {
      if (event.type === 'text_delta') deltas.push(event.delta)
    }
    const reply = await stream.result()
    results.push({ api: model.api, stop: reply.stopReason, deltas, total: reply.usage.totalTokens })
  }
  return results
}

async function classifyImages(models, origin, images) {
  const source = models.getModelOfType('classifier', 'openai', 'gpt-6-luna')
  const model = { ...source, baseUrl: origin + '/v1' }
  const context = {
    images,
    state: { expected: ['红色圆形', '蓝色方形'] },
    questions: { match: { type: 'bool', instructions: '图形和顺序是否一致？', criteria: {} } },
  }
  const reply = await models.classify(model, context, settings)
  const unsupported = await models.classify({ ...model, input: ['text'] }, context, settings)
  return {
    stop: reply.stopReason, match: reply.answers.match?.probability,
    total: reply.usage?.totalTokens, unsupported: unsupported.stopReason,
  }
}

// 已完成的工具调用放在历史里，由 SDK 负责将成功和失败结果中的图片转换成目标协议。
async function toolImages(models, origin, pictures) {
  const results = []
  for (const [provider, id] of vision) {
    const source = models.getModel(provider, id)
    const model = { ...source, baseUrl: origin + (provider === 'anthropic' ? '' : '/v1') }
    const tool = { name: 'render', description: 'Render a diagram', parameters: { type: 'object', properties: {} } }
    const call = fauxToolCall(tool.name, {}, { id: 'call_picture' })
    const reply = fauxAssistantMessage(call, { stopReason: 'toolUse', timestamp: 2 })
    for (const isError of [false, true]) {
      const messages = [
        { role: 'user', content: '查看渲染结果', timestamp: 1 },
        { ...reply, provider, model: id, api: model.api },
        {
          role: 'toolResult', toolName: tool.name, toolCallId: call.id, isError, timestamp: 3,
          content: [{ type: 'text', text: isError ? '错误预览' : '已完成' }, ...pictures],
        },
      ]
      const response = await models.complete(model, { messages, tools: [tool] }, settings)
      results.push({ api: model.api, isError, stop: response.stopReason, text: response.content[0]?.text })
    }
  }
  return results
}

function summary(result) {
  const usage = result.usage
  return {
    stop: result.stopReason,
    blocks: result.output.map(item => item.type === 'text' ? item.text : item.mimeType),
    ...(result.responseId ? { id: result.responseId } : {}),
    ...(usage ? { usage: [usage.input, usage.output, usage.cacheRead, usage.cacheWrite,
      usage.reasoning, usage.imageOutput, usage.totalTokens] } : {}),
    ...(result.errorMessage ? { error: result.errorMessage } : {}),
  }
}

async function rejectedInputs(models, origin, pictures) {
  const prompt = { type: 'text', text: '用参考图制作预览。' }
  const first = models.getModelOfType('image', ...generators[0])
  const last = models.getModelOfType('image', ...generators[2])
  const chat = models.getModel('openai', 'gpt-4o-mini')
  const results = []
  for (const [source, input] of [[first, pictures], [{ ...last, input: ['text'] }, [prompt, ...pictures]], [chat, [prompt]]]) {
    const reply = await models.generateImages({ ...source, baseUrl: origin + '/v1' }, { input }, settings)
    results.push(summary(reply))
  }
  return results
}

async function renderImage(models, origin, directory) {
  const source = models.getModelOfType('image', ...generators[2])
  const result = await models.generateImages({ ...source, baseUrl: origin + '/render' }, {
    input: [{ type: 'text', text: '生成横向渐变图。' }],
  }, { ...settings, aspectRatio: '16:9', sessionId: 'preview', metadata: { purpose: 'roundtrip' } })
  if (result.stopReason !== 'stop') throw Error(result.errorMessage)
  const image = await saveImage(join(directory, 'preview.png'), result.output[0])
  const bytes = Buffer.from(image.data, 'base64')
  return {
    id: result.responseId, type: image.mimeType, signature: bytes.subarray(0, 8).toString('hex'),
    width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20),
  }
}

// 使用 SDK 自带的三种图像协议。先做纯文本请求，再把写回并重新读取的图片用于参考图请求。
export async function imageOperations(origin, directory) {
  const models = builtinModels()
  const inputs = [
    await imageFile(join(directory, 'circle.png'), 'image/png'),
    await imageFile(join(directory, 'square.jpg'), 'image/jpeg'),
  ]
  const generated = []
  let pictures
  for (const [provider, id] of generators) {
    const source = models.getModelOfType('image', provider, id)
    const model = { ...source, baseUrl: origin + '/v1' }
    const prompt = { type: 'text', text: '画一个红色圆形和一个蓝色方形。' }
    const options = { ...settings, aspectRatio: '1:1', size: '1K' }
    const first = await models.generateImages(model, { input: [prompt] }, options)
    const output = first.output.filter(item => item.type === 'image')
    if (output.length !== inputs.length) throw Error(model.api + ': ' + (first.errorMessage ?? 'Unexpected image count'))
    pictures = []
    for (const [index, image] of output.entries()) {
      const path = join(directory, model.api + (index === 0 ? '.png' : '.jpg'))
      const saved = await saveImage(path, image)
      if (saved.data !== inputs[index].data || saved.mimeType !== inputs[index].mimeType) {
        throw Error('Unexpected image bytes for ' + model.api)
      }
      pictures.push(saved)
    }
    const reference = await models.generateImages(model, { input: [prompt, ...pictures] }, options)
    const images = reference.output.filter(item => item.type === 'image')
    if (images.length !== inputs.length || images.some((item, index) => item.data !== inputs[index].data)) {
      throw Error('Reference image mismatch for ' + model.api)
    }
    const invalid = await models.generateImages({ ...model, baseUrl: origin + '/invalid' }, { input: [prompt] }, options)
    const limited = await models.generateImages({ ...model, baseUrl: origin + '/limited' }, { input: [prompt] }, options)
    const aborted = await models.generateImages(model, { input: [prompt] }, { ...options, signal: AbortSignal.abort() })
    generated.push({
      api: model.api, first: summary(first), reference: summary(reference),
      invalid: summary(invalid), limited: summary(limited), aborted: aborted.stopReason,
    })
  }
  const chat = await readImages(models, origin, pictures)
  const classification = await classifyImages(models, origin, pictures)
  const large = await imageFile(join(directory, 'gradient.png'), 'image/png')
  const source = models.getModelOfType('image', ...generators[0])
  const reference = await models.generateImages({ ...source, baseUrl: origin + '/large' }, {
    input: [{ type: 'text', text: '保留原图尺寸。' }, large],
  }, settings)
  if (reference.stopReason !== 'stop') throw Error(reference.errorMessage)
  const copy = await saveImage(join(directory, 'large.png'), reference.output[0])
  if (copy.data !== large.data || copy.mimeType !== large.mimeType) throw Error('Large image changed')
  const tools = await toolImages(models, origin, pictures)
  const controller = new AbortController()
  const interrupted = await models.generateImages({ ...source, baseUrl: origin + '/cancel' }, {
    input: [{ type: 'text', text: '中途取消' }],
  }, { ...settings, signal: controller.signal, onResponse: () => controller.abort() })
  const download = await fetch(origin + '/download/circle.png', { headers: { authorization: 'Bearer ' + settings.apiKey } })
  const cloned = download.clone()
  const path = join(directory, 'download.png')
  await writeFile(path, download.body)
  const blob = await cloned.blob()
  const saved = await imageFile(path, blob.type)
  if (saved.data !== inputs[0].data || (await buffer(blob.stream())).toString('base64') !== saved.data) {
    throw Error('Downloaded bytes do not match the original PNG')
  }
  return {
    generated, chat, classification, largeBytes: Buffer.from(copy.data, 'base64').length, tools,
    rendered: await renderImage(models, origin, directory),
    rejected: await rejectedInputs(models, origin, pictures),
    interrupted: [interrupted.stopReason, interrupted.output.length],
    download: [download.status, saved.mimeType, blob.size],
  }
}
