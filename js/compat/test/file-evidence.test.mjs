import assert from 'node:assert/strict'
import test from 'node:test'
import { fileEvidenceCases } from '../file-evidence.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'

// 两个文件模式使用相同脚本，原生端在两个独立工作目录实际读写。
test('fileEvidenceExercisesBothModes', async () => {
  const cases = fileEvidenceCases()
  for (const name of ['file-entries', 'empty-path', 'read-file-options', 'working-directory', 'file-members']) {
    const pair = cases.filter(item => item.id.startsWith('behavior/' + name + '-'))
    assert.deepEqual(pair.map(item => item.mode), ['memory', 'files'])
    assert.equal(pair[0].source, pair[1].source)
  }
  const names = [
    'access', 'mkdir', 'readFile', 'open', 'readv', 'write', 'close', 'createWriteStream', 'exists',
    'promises.access', 'promises.open', 'promises.readdir', 'promises.realpath',
  ]
  for (const item of cases.slice(0, 2)) {
    assert.deepEqual(new Set(item.verifiedApis), new Set(names.map(name => 'node:fs.' + name)))
    for (const id of item.verifiedApis) assert.equal(item.verificationTypes[id], 'call')
  }
  for (const item of cases.slice(2, 4)) {
    assert.equal(item.verifiedApis.length, 17)
    assert.equal(item.verificationTypes['node:fs.existsSync'], 'call')
    for (const name of ['access', 'stat', 'lstat', 'statfs', 'readFile', 'open', 'readdir', 'opendir']) {
      assert.equal(item.verificationTypes['node:fs.' + name + 'Sync'], 'call')
      assert.equal(item.verificationTypes['node:fs/promises.' + name], 'call')
    }
  }
  for (const item of cases.slice(4, 6)) {
    assert.deepEqual(item.verifiedApis, ['node:fs.readFile', 'node:fs.readFileSync', 'node:fs.promises.readFile',
      'node:fs/promises.readFile', 'node:fs/promises.open'])
  }
  for (const item of cases.slice(6, 8)) {
    assert.deepEqual(item.fixtures.map(row => row.path), ['workspace/note.txt', 'workspace/sub dir/note.txt'])
    assert.equal(item.verificationTypes['node:process.chdir'], 'call')
    assert.equal(item.verificationTypes['node:process.cwd'], 'call')
  }
  const results = await executeSuite(new NodeReferenceAdapter(), cases)
  for (const item of results) {
    assert.equal(item.status, 'pass', item.error?.message)
    assert.equal(item.value, 'ok')
    assert.equal(item.stdout, '')
    assert.equal(item.stderr, '')
  }
})
