import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CodemodeSandbox, InlineCodemodeSandbox, loadQuickJSWasm } from '@earendil-works/pi-codemode'
import { durableDemo } from '../durable.mjs'
import { conversation, documentedQuickStart, isolatedFixture, replay, sandboxLifecycle, workerFixture } from './durable.mjs'
import { quickStart } from '../quick-start.mjs'
import { park, resume } from '../recovery.mjs'
import { recordRecovery } from './record-recovery.mjs'
import { recordSqlite } from './record-sqlite.mjs'

const expected = {
  status: 'done', answer: '42', sameSubmission: true, modelCalls: 2,
  calls: [{ a: 6, b: 7, value: 42 }], nested: [],
}

// 原结果已提交时，同一恢复凭据不能重复增量和乘法，下一轮仍能复用原文件。
test('reopenSettledSubmission', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-resume-'))
  t.after(() => rm(root, { recursive: true }))
  for (const storage of ['jsonl', 'sqlite']) {
    const file = join(root, storage)
    const { ticket } = await park(file, { storage, requestId: 'first' })
    const first = await resume(file, ticket, 5, { storage })
    const restored = await resume(file, ticket, 10, { storage })
    assert.equal(restored.delivery, undefined)
    assert.equal(restored.answer, first.answer)
    assert.equal(restored.next, first.next)
    assert.equal(restored.product, 42)
    assert.equal(restored.products, 0)
    const second = await park(file, { storage, requestId: 'second' })
    assert.equal((await resume(file, second.ticket, 1, { storage })).answer, '43')
  }
})

// 官方 SQLite 存储在四个独立 Node 进程中重开，表名前缀应隔离，同一任务不得重复执行乘法。
test('recoverDefaultWorkerFromSqlite', { timeout: 30000 }, async () => {
  const viewer = { integrity: 'ok', journal: 'wal', readOnlyError: 8, refused: 'ReadOnlySession' }
  assert.deepEqual(await recordSqlite(), {
    start: { modelCalls: 1, products: 1, separate: true },
    pending: { ...viewer, status: 'placed', pending: 1 },
    resumed: {
      status: 'done', delivery: 'delivered', reason: 'signal', product: 42,
      answer: '43', sameSubmission: true, duplicateCalls: 0, products: 0, next: '84',
    },
    completed: { ...viewer, status: 'done', pending: 0 },
  })
})

// 官方快速开始的提供程序、流式请求与 AssistantEntry 提交结果。
test('durableQuickStart', { timeout: 15000 }, async () => {
  assert.deepEqual(await documentedQuickStart(), {
    requests: [{
      path: '/v1/responses', model: 'gpt-6-sol', stream: true,
      question: 'What is the capital of France?', authenticated: true,
    }],
    result: { status: 'done', role: 'assistant', text: 'Paris' },
  })
  assert.deepEqual(await quickStart('Pi Durable'), { status: 'done', role: 'assistant', text: 'Echo · Pi Durable' })
})

// 普通工具的完整回合，重复同一 requestId 不应再发模型请求或运行工具。
test('durableSubmission', { timeout: 15000 }, async () => {
  assert.deepEqual(await durableDemo(), expected)
})

for (const mode of ['worker', 'inline']) {
  // 两种内置沙箱执行相同的真实嵌套工具，验证状态、分支、工具发现和脚本失败后的下一轮。
  test('durableCodeMode ' + mode, { timeout: 30000 }, async t => {
    const sandbox = mode === 'worker' ? new CodemodeSandbox() : new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() })
    t.after(() => sandbox.close())
    assert.deepEqual(await durableDemo(sandbox), { ...expected, nested: [['multiply', 'ok']] })
    assert.deepEqual(await conversation(sandbox), {
      offered: ['codemode'], callable: ['multiply'], values: ['42', '45', '84', '45'],
      signature: true, globals: 'undefined,undefined,undefined,undefined,undefined',
      recursiveRejected: true, scriptError: true, products: [42],
    })
    const sample = await replay(sandbox)
    assert.deepEqual(await replay(sandbox), sample)
    assert.match(sample.fingerprint, /quickjs-wasi.*prelude/)
    assert.deepEqual(sample.value.slice(1), [[6, 1100], [14, 1200]])
    assert.equal(sample.writes.set.total, 20)
    assert.deepEqual(sample.during, { seq: 2, issued: 2 })
  })
}

// 脚本失败时丢弃本次写入；任务取消、执行中断后仍能启动新 VM。
test('codeModeLifecycle', { timeout: 15000 }, async () => {
  assert.deepEqual(await sandboxLifecycle(), {
    stopped: 'aborted', aborted: true, failed: 'script', saved: false,
    interrupted: 'timeout', next: 42, output: [{ type: 'text', text: 'undefined' }],
  })
})

// 通过本地 Worker 连接内置远端沙箱，两个并行工具均须有真实调用记录，确定性结果与内联实现一致。
test('isolatedCodeMode', { timeout: 30000 }, async t => {
  const { result, ordered } = await isolatedFixture()
  assert.deepEqual(result, {
    ...expected, answer: '42,72', nested: [['multiply', 'ok'], ['multiply', 'ok']],
    calls: [{ a: 6, b: 7, value: 42 }, { a: 8, b: 9, value: 72 }],
  })
  const inline = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() })
  t.after(() => inline.close())
  assert.deepEqual(ordered, await replay(inline))
})

// 取消计算中的默认 Worker，等退出回执后再启动一次，核对资源释放和工具执行次数。
test('defaultWorkerLifecycle', { timeout: 30000 }, async () => {
  const result = await workerFixture()
  assert.equal(result.aborted, 'aborted')
  assert.equal(result.next, 42)
  assert.ok(result.started >= 12)
  assert.equal(result.started, result.released)
  assert.deepEqual(result.code, { ...expected, nested: [['multiply', 'ok']] })
  assert.deepEqual(result.branch.products, [42])
})

// 在持久化工具等待信号时结束进程，重新打开日志并重放代码，已成功的工具不能再执行。
test('recoverCodeModeInNewProcess', { timeout: 30000 }, async () => {
  const reader = { requestId: 'calculation', error: 'JsonlStorageReadOnlyError' }
  assert.deepEqual(await recordRecovery(), {
    start: { modelCalls: 1, products: 1 },
    pending: { ...reader, status: 'placed' },
    resumed: {
      status: 'done', delivery: 'delivered', reason: 'signal', product: 42,
      answer: '43', sameSubmission: true, duplicateCalls: 0, products: 0, next: '84',
    },
    completed: { ...reader, status: 'done' },
  })
})
