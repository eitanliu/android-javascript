import OpenAI, { toFile, toStreamingFile } from 'openai'
import Anthropic, { toFile as toAttachment } from '@anthropic-ai/sdk'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import { openAsBlob } from 'node:fs'

// 固定字节包含 NUL、非 UTF-8 内容和中文，验证二进制数据不会被当作普通文本转换。
export const attachment = Buffer.concat([Buffer.of(0, 255, 13, 10), Buffer.from('附件内容')])
const apiKey = 'local-fixture'

export async function files(origin, provider, filename, waitForFirst) {
  const openai = provider === 'openai'
  const settings = { apiKey, maxRetries: 0, baseURL: origin + (openai ? '/v1' : '') }
  const client = openai ? new OpenAI(settings).files : new Anthropic(settings).beta.files
  const response = await fetch('data:application/octet-stream;base64,' + attachment.toString('base64'))
  const file = await (openai ? toFile : toAttachment)(response, '附件 01.bin', { lastModified: 123 })
  const created = openai
    ? await client.create({ file, purpose: 'user_data' })
    : await client.upload({ file })
  const download = openai ? await client.content(created.id) : await client.download(created.id)
  const blob = await download.blob()
  const url = URL.createObjectURL(blob)
  let range
  try {
    const partial = await fetch(url, { headers: { range: 'bytes=1-3' } })
    range = [partial.status, Buffer.from(await partial.bytes()).toString('hex')]
  } finally {
    URL.revokeObjectURL(url)
  }

  // 第二次读取真实文件，在一个汉字内切开。惰性上传要等服务收到首段才允许读取余下内容。
  const options = { type: 'application/octet-stream' }
  const source = await openAsBlob(filename, options)
  async function* chunks() {
    yield await source.slice(0, 5).bytes()
    if (openai) await waitForFirst()
    yield* source.slice(5).stream()
  }
  const second = openai
    ? await client.create({ file: toStreamingFile(chunks(), 'stream.bin', options), purpose: 'user_data' })
    : await client.upload({ file: await toAttachment(chunks(), 'stream.bin', options) })
  const ids = []
  for await (const entry of client.list({ limit: 1 })) ids.push(entry.id)
  let missing
  try {
    if (openai) await client.retrieve('absent')
    else await client.retrieveMetadata('absent')
  } catch (error) {
    missing = error.status
  }
  return {
    uploaded: [created.id, second.id],
    ids, missing, range,
    file: [file.name, file.type, file.size],
    download: [blob.type, Buffer.from(await blob.bytes()).toString('hex')],
  }
}

export async function classify(origin) {
  const models = builtinModels()
  const source = models.getModelsOfType('classifier').find(model =>
    model.api === 'openai-decisions' && model.provider === 'openai')
  const model = { ...source, baseUrl: origin + '/v1' }
  const context = {
    state: { title: '文件上传完成', files: 2 },
    questions: {
      action: { type: 'choice', instructions: '操作类型', criteria: { read: '读', write: '写' } },
      progress: { type: 'score', instructions: '进度', criteria: ['未开始', '进行中', '完成'] },
      done: { type: 'bool', instructions: '是否已完成', criteria: { true: '完成', false: '未完成' } },
    },
  }
  const statuses = []
  const options = { apiKey, maxRetries: 1, onResponse: ({ status }) => { statuses.push(status) } }
  const success = await models.classify(model, context, options)
  const malformed = await models.classify(model, context, options)
  const cancelled = await models.classify(model, context, { ...options, signal: AbortSignal.abort() })
  const usage = value => value && [value.input, value.output, value.cacheRead, value.cacheWrite, value.totalTokens]
  return {
    statuses, answers: success.answers, stop: success.stopReason, usage: usage(success.usage),
    malformed: [malformed.stopReason, malformed.answers, usage(malformed.usage)],
    cancelled: cancelled.stopReason,
  }
}
