import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { AssistantEntry, createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable'
import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node'
import { provider } from './chat.mjs'
import { installArithmetic } from './durable.mjs'

// 应用直接重开同一磁盘目录。可选快照输入供隔离测试和跨环境对照使用。
async function openStorage(directory, history, context) {
  if (!directory) return new MemoryStorage()
  await mkdir(directory, { recursive: true })
  for (const { name, text } of history) {
    if (!/^(?:main|(?:task|doc)-\d+)\.jsonl$/.test(name)) throw Error('INVALID_HISTORY')
    await writeFile(join(directory, name), text)
  }
  return openNodeJsonlStorage(directory, context, { fsync: true })
}

async function snapshot(directory) {
  if (!directory) return []
  const files = await readdir(directory)
  return Promise.all(files.filter(name => name.endsWith('.jsonl')).map(async name => ({
    name, text: await readFile(join(directory, name), 'utf8'),
  })))
}

function textOf(message) {
  return message.content.filter(item => item.type === 'text').map(item => item.text).join('')
}

// 订阅可能合并多次提交或只覆盖最近的窗口。用本轮已提交的完整记录统计用量和嵌套调用。
async function counts(root, settled, context) {
  const range = { minEntryId: settled.entry, maxEntryId: settled.answer, order: 'ascending' }
  let tokens = 0
  let codeCalls = 0
  let nested = 0
  let cursor
  do {
    const page = await root.entries(range, 50, cursor, context)
    for (const entry of page.items) {
      const message = entry.model?.[0]
      if (entry.kind === 'pi.assistant') tokens += message.usage?.totalTokens ?? 0
      if (entry.kind !== 'pi.tool-result' || message?.toolName !== 'codemode') continue
      if (!message.isError) codeCalls++
      const calls = message.details?.calls ?? []
      nested += calls.filter(call => call.name === 'multiply' && call.status === 'ok').length
    }
    cursor = page.next
  } while (cursor)
  return { tokens, codeCalls, nested }
}

// watch 交付当前视图。流中未赶上下一次局部提交的文本，从最终助手条目补齐。
async function send(root, prompt, context, notify) {
  const watch = await root.watch(context)
  let last = watch.value.entries.at(-1)?.id ?? 0
  let partial = ''
  let deltas = 0
  let failure
  async function publish(message) {
    const value = textOf(message)
    if (value !== partial && value.startsWith(partial)) {
      deltas++
      await notify({ type: 'text', text: value.slice(partial.length) })
      partial = value
    }
  }
  async function commit(entry) {
    if (entry.id <= last) return
    last = entry.id
    const message = entry.model?.[0]
    if (entry.kind === 'pi.assistant') {
      if (message.stopReason === 'error') {
        const status = /^(?:HTTP |custom API error \()?(\d{3})\b/.exec(message.errorMessage ?? '')?.[1]
        failure = status ? 'HTTP_' + status : 'STREAM_ERROR'
      }
      await publish(message)
      partial = ''
    }
  }
  async function apply(value) {
    for (const entry of value.entries) await commit(entry)
    const current = value.docs['pi.live']?.generation?.message
    if (current) await publish(current)
  }
  // stop() 不等已进入的监听回调，先排空它才能补交尾段并让宿主回收会话。
  let rendering = Promise.resolve()
  watch.start(call => {
    if (call.kind !== 'value') return
    rendering = rendering.then(() => apply(call.value))
    return rendering
  })
  let settled
  try {
    const submission = await root.submit({ type: 'input', content: prompt }, context)
    settled = await submission.wait(context)
  } finally {
    await watch.stop()
    await rendering
  }
  await apply(watch.value)
  if (settled.status !== 'done' || settled.type !== 'input') throw Error(failure ?? 'STREAM_ERROR')
  const answer = await root.commit(tx => tx.entry(AssistantEntry, settled.answer), context)
  await commit(answer)
  return { status: settled.status, deltas, stop: answer.model[0].stopReason, ...await counts(root, settled, context) }
}

export async function durableChat(settings, notify, signal) {
  const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
  signal?.throwIfAborted()
  const { models, model } = provider(settings)
  const { directory, history = [], prompt, useTool } = settings
  const sandbox = useTool ? new CodemodeSandbox() : undefined
  try {
    const registry = createRegistry()
    let calls = 0
    if (sandbox) installArithmetic(registry, sandbox, async ({ a, b, value }) => {
      calls++
      await notify({ type: 'tool', name: 'multiply', a, b, result: String(value) })
    })
    const storage = await openStorage(directory, settings.persistent ? [] : history, context)
    const harness = await Harness.open(storage, {
      models, registry,
      settings: { stream: { maxRetries: 0 }, retry: { maxRetries: 0 } },
    }, context)
    let result
    try {
      const agent = { model: { provider: model.provider, modelId: model.id } }
      const root = await harness.root(context, { agent })
      harness.resume()
      result = await send(root, prompt, context, notify)
    } finally {
      await harness.close(BACKGROUND_CONTEXT)
    }
    return { ...result, calls, messages: settings.persistent ? [] : await snapshot(directory) }
  } finally {
    await sandbox?.close()
  }
}
