import assert from 'node:assert/strict'
import test from 'node:test'
import { fileEvidenceCases } from '../file-evidence.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'

// 两个文件模式使用相同脚本，原生端在两个独立工作目录实际读写。
test('fileEvidenceExercisesBothModes', async () => {
  const cases = fileEvidenceCases()
  assert.deepEqual(cases.map(row => row.mode), ['memory', 'files'])
  assert.equal(cases[0].source, cases[1].source)
  assert.equal(new Set(cases[0].verifiedApis).size, 7)
  const results = await executeSuite(new NodeReferenceAdapter(), cases)
  for (const item of results) {
    assert.equal(item.status, 'pass', item.error?.message)
    assert.equal(item.value, 'ok')
    assert.equal(item.stdout, '')
    assert.equal(item.stderr, '')
  }
})
