import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node'
import { park, resume } from '../recovery.mjs'

// 观察者可以读取已确认的提交，不修复末尾残行，也不能追加新提交。
export async function observe(directory, ticket) {
  const storage = await openNodeJsonlStorage(directory, context, { readOnly: true })
  try {
    const record = await storage.submission(ticket.submissionId, context)
    const error = await storage.commit([], () => {}, context).then(() => null, reason => reason.name)
    return { status: record.status, requestId: record.requestId, error }
  } finally {
    await storage.close(context)
  }
}

// 内存卷在同一个 JS 会话内重开四次，卷的寿命与其所在的 isolate 一致。
export async function reopenInMemory() {
  const directory = '/state'
  const { ticket, ...start } = await park(directory)
  const pending = await observe(directory, ticket)
  const resumed = await resume(directory, ticket)
  const completed = await observe(directory, ticket)
  return { start, pending, resumed, completed }
}
