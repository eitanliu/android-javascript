import assert from 'node:assert/strict'
import test from 'node:test'
import { forkCases } from '../fork-modes.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'

// 正向命令只使用本次工作目录里的脚本，未授权样本不携带可运行的脚本或成功分支证据。
test('forkCasesRequireIpcAndPreserveDisconnectOrder', async () => {
  const cases = forkCases()
  const results = await executeSuite(new NodeReferenceAdapter(), cases)
  const read = name => results.find(row => row.id === 'integration/fork-' + name).value
  for (const [i, item] of cases.entries()) {
    assert.equal(results[i].status, 'pass', results[i].error?.message)
    if (item.denyChildren) {
      assert.equal(item.verifiedBranches, undefined)
      assert.equal(item.fixtures, undefined)
      continue
    }
    assert.equal(item.mode, 'fork')
    assert.equal(item.fixtures.length, 1)
    assert.equal(item.fixtures[0].path, item.id.slice('integration/fork-'.length) + '.cjs')
    if (item.id === 'integration/fork-tail') assert.equal(item.verifiedBranches['node:child_process.fork'], 'fork-tail')
    for (const id of Object.keys(item.verifiedBranches)) {
      assert.equal(item.verificationTypes[id], 'call')
      assert.ok(item.verifiedApis.includes(id))
    }
  }
  assert.equal(read('child'), 'spawn,message,message,disconnect,exit')
  assert.equal(read('tail'), '[2,7]')
  assert.equal(read('advanced'), 'advanced')
  assert.equal(read('cluster'), 'fork,online,message,message,disconnect,exit')
  assert.equal(read('denied'), 'denied')
})
