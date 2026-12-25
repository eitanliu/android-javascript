import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import { MemoryStorage } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { StoreStorage } from '@earendil-works/pi-durable/storage/store'
import { createEnvConformance, createStorageConformance } from '@earendil-works/pi-durable/testing'

// 上游把测试与断言库分离。沿用原始用例，错误须同时满足拒绝和消息内容两个条件。
const assertions = {
  ok: assert.ok,
  strictEqual: assert.strictEqual,
  deepEqual: assert.deepStrictEqual,
  partialDeepEqual: assert.partialDeepStrictEqual,
  greaterThan(actual, expected) {
    assert.ok(actual > expected, actual + ' <= ' + expected)
  },
  rejects(operation, message) {
    return assert.rejects(operation, error => error.message.includes(message))
  },
}

async function workspace(use) {
  const path = await mkdtemp(join(tmpdir(), 'durable-check-'))
  try {
    await use(path)
  } finally {
    await rm(path, { force: true, recursive: true })
  }
}

async function storageCase(kind, path, use) {
  const file = join(path, 'session.db')
  let store
  let storage
  try {
    if (kind === 'memory') storage = new MemoryStorage()
    else if (kind === 'jsonl') storage = await openNodeJsonlStorage(path, context)
    else if (kind === 'sqlite') storage = await openNodeSqliteStorage(file)
    else if (kind === 'store') {
      store = await openStore(sqliteBackend(await openNodeSqliteDatabase(file)), context)
      storage = await StoreStorage.open(store, 'test.durable', context)
    } else throw Error('Unknown storage ' + kind)
    await use(storage)
  } finally {
    try {
      await storage?.close(context)
    } finally {
      await store?.close(context)
    }
  }
}

export function cases(kind) {
  if (kind === 'env' || kind === 'polling') {
    const watch = kind === 'polling' ? { mode: 'polling', pollIntervalMs: 100 } : undefined
    return createEnvConformance({
      assertions,
      withEnv: use => workspace(cwd => use(new NodeExecutionEnv({ cwd, watch }))),
    })
  }
  return createStorageConformance({
    assertions,
    withStorage: use => workspace(path => storageCase(kind, path, use)),
  })
}

// 一条失败仍要检查后续独立场景，返回上游名称以便直接复测。
export async function checkCases(kind) {
  const passed = []
  const failed = {}
  for (const item of cases(kind)) {
    try {
      await item.run()
      passed.push(item.name)
    } catch (error) {
      failed[item.name] = String(error.stack || error)
    }
  }
  return { passed, failed }
}
