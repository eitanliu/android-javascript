import assert from 'node:assert/strict'
import test from 'node:test'
import { AndroidAdapter } from '../android.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { processModeCases } from '../process-modes.mjs'

const item = processModeCases().find(entry => entry.mode === 'app-current-priority')

// 截取发送前的请求，确认设备只接收用例标识和模式，不让控制端指定脚本或目标参数。
test('priorityRequestUsesOnlyTheFixedAction', async () => {
  const sent = []
  const adapter = new AndroidAdapter('test-only', async (serial, args, input) => {
    if (input) sent.push(JSON.parse(input))
    throw Error('Transport intercepted')
  })
  await assert.rejects(adapter.execute(item), /Transport intercepted/)
  assert.deepEqual(sent, [{ id: 'behavior/process-current-priority', mode: 'app-current-priority' }])
  assert.equal(item.verificationTypes['node:os.setPriority'], 'call')
  assert.equal(item.verifiedBranches['node:os.setPriority'], 'same-priority')
})

// 两端严格核对固定声明。伪造的请求在创建进程或发送设备请求之前即应失败。
test('priorityRequestRejectsCallerInputs', async () => {
  const android = new AndroidAdapter('test-only', async () => assert.fail('Unexpected device request'))
  const node = new NodeReferenceAdapter()
  for (const change of [
    { source: "return 'unexpected'" }, { args: ['1'] }, { env: { TEST: '1' } },
    { id: 'other' }, { mode: 'default' }, { flags: ['--no-warnings'] },
    { fixtures: [{ path: 'test.js', base64: '' }] },
  ]) {
    await assert.rejects(node.execute({ ...item, ...change }), /fixed current-priority case/)
    await assert.rejects(android.execute({ ...item, ...change }), /fixed current-priority case/)
  }
})
