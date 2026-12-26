import assert from 'node:assert/strict'
import test from 'node:test'
import { fileEvidenceCases } from '../file-evidence.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'

// 两个文件模式使用相同脚本，原生端在两个独立工作目录实际读写。
test('fileEvidenceExercisesBothModes', async () => {
  const cases = fileEvidenceCases()
  assert.deepEqual(cases.map(row => row.mode), ['memory', 'files', 'memory', 'files'])
  assert.equal(cases[0].source, cases[1].source)
  assert.equal(cases[2].source, cases[3].source)
  const names = [
    'access', 'mkdir', 'readFile', 'open', 'readv', 'write', 'close', 'createWriteStream', 'exists',
    'promises.access', 'promises.open', 'promises.readdir', 'promises.realpath',
  ]
  for (const item of cases.slice(0, 2)) {
    assert.deepEqual(new Set(item.verifiedApis), new Set(names.map(name => 'node:fs.' + name)))
    for (const id of item.verifiedApis) assert.equal(item.verificationTypes[id], 'call')
  }
  for (const item of cases.slice(2)) {
    assert.equal(item.verifiedApis.length, 17)
    assert.equal(item.verificationTypes['node:fs.existsSync'], 'call')
    for (const name of ['access', 'stat', 'lstat', 'statfs', 'readFile', 'open', 'readdir', 'opendir']) {
      assert.equal(item.verificationTypes['node:fs.' + name + 'Sync'], 'call')
      assert.equal(item.verificationTypes['node:fs/promises.' + name], 'call')
    }
  }
  const results = await executeSuite(new NodeReferenceAdapter(), cases)
  for (const item of results) {
    assert.equal(item.status, 'pass', item.error?.message)
    assert.equal(item.value, 'ok')
    assert.equal(item.stdout, '')
    assert.equal(item.stderr, '')
  }
})
