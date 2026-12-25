import { DatabaseSync } from 'node:sqlite'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai/models'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { park, resume } from '../recovery.mjs'

const options = { storage: 'sqlite', prefix: 'sample_' }

export async function startSqlite(file) {
  const start = await park(file, options)
  const separate = await openNodeSqliteStorage(file, { prefix: 'second_' })
  try {
    const other = await separate.submission(start.ticket.submissionId, context)
    return { ...start, separate: other === undefined }
  } finally {
    await separate.close(context)
  }
}

export function resumeSqlite(file, ticket, amount = 1) {
  return resume(file, ticket, amount, options)
}

export async function inspectSqlite(file, ticket) {
  // 数据库连接只读与 Harness 只读的含义不同。当前 SDK 即使在已有数据库上也会检查和写入迁移记录。
  const check = new DatabaseSync(file, { readOnly: true })
  let integrity
  let journal
  try {
    integrity = check.prepare('PRAGMA integrity_check').get().integrity_check
    journal = check.prepare('PRAGMA journal_mode').get().journal_mode
  } finally {
    check.close()
  }
  const { prefix } = options
  let readOnlyError
  try {
    const readonly = await openNodeSqliteStorage(file, { prefix, mode: 'read-only' })
    await readonly.close(context)
  } catch (error) {
    readOnlyError = error.errcode
  }
  const storage = await openNodeSqliteStorage(file, { prefix })
  const record = await storage.submission(ticket.submissionId, context)
  const viewer = await Harness.open(storage, { models: createModels(), registry: createRegistry(), readOnly: true }, context)
  try {
    const { submissions } = await viewer.inspect(context)
    let refused
    try {
      viewer.resume()
    } catch (error) {
      refused = error.name
    }
    return { integrity, journal, readOnlyError, status: record.status, pending: submissions.length, refused }
  } finally {
    await viewer.close(context)
  }
}

export async function sqliteInMemory() {
  const file = '/memory.sqlite'
  const { ticket, ...start } = await startSqlite(file)
  const pending = await inspectSqlite(file, ticket)
  const resumed = await resumeSqlite(file, ticket)
  const completed = await inspectSqlite(file, ticket)
  return { start, pending, resumed, completed }
}
