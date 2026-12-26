import assert from 'node:assert/strict'
import test from 'node:test'
import { directoryCases } from '../directory-cases.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'

// 真实目录由工厂取得。读取和关闭是调用证据，不能把 instanceof 当成直接构造成功。
test('directoryCasesUsePublicFactories', async () => {
  const tests = directoryCases()
  assert.deepEqual(tests.map(item => item.mode), ['memory', 'files'])
  assert.equal(tests[0].source, tests[1].source)
  for (const item of tests) {
    assert.equal(item.verificationTypes['node:fs.Dir'], 'value')
    for (const method of ['read', 'readSync', 'close', 'closeSync', 'entries']) {
      assert.equal(item.verificationTypes['node:fs.Dir.prototype.' + method], 'call')
    }
  }
  const results = await executeSuite(new NodeReferenceAdapter(), tests)
  for (const row of results) {
    assert.equal(row.status, 'pass', row.error?.message)
    assert.equal(row.value, 'ok')
    assert.equal(row.stdout, '')
    assert.equal(row.stderr, '')
  }
})
