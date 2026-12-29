import assert from 'node:assert/strict'
import test from 'node:test'
import { watchCases } from '../watch-cases.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'

// 参数拒绝与真正交付事件分别记录。同一输入在两种文件模式复用。
test('watchCasesSeparateErrorsFromDelivery', async () => {
  const cases = watchCases()
  for (const name of ['options', 'queue']) {
    const selected = cases.filter(item => item.id.startsWith('behavior/watch-' + name + '-'))
    assert.deepEqual(selected.map(item => item.mode), ['memory', 'files'])
    assert.equal(selected[0].source, selected[1].source)
    for (const item of selected) {
      for (const key of ['node:fs.promises.watch', 'node:fs/promises.watch']) {
        assert.equal(item.verificationTypes[key], name === 'queue' ? 'call' : 'error')
      }
    }
  }
  const poll = cases.filter(item => item.id.startsWith('behavior/watch-poll-'))
  assert.deepEqual(poll.map(item => item.mode), ['memory', 'files'])
  for (const item of poll) {
    assert.deepEqual(item.verifiedApis, ['node:fs.watchFile', 'node:fs.unwatchFile', 'node:process.getActiveResourcesInfo'])
  }
  for (const row of await executeSuite(new NodeReferenceAdapter(), cases)) {
    assert.equal(row.status, 'pass', row.error?.message)
    assert.equal(row.value, 'ok')
    assert.equal(row.stdout, '')
    assert.equal(row.stderr, '')
  }
})
