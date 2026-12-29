import assert from 'node:assert/strict'
import test from 'node:test'
import { fileReviewCases } from '../review-files.mjs'
import { executeSuite, validateCases } from '../protocol.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { mergeReflection, reflectionCases } from '../reflect.mjs'

// 两个模块入口、四个流构造名和五种事件接收者都需要独立样本，拒绝分支与常量不计入正常调用。
test('fileReviewPreservesReceiverAndOutcome', () => {
  const cases = fileReviewCases()
  validateCases(cases)
  const byName = Object.fromEntries(cases.map(row => [row.id.replace('behavior/review-files-', ''), row]))
  for (const row of cases) {
    assert.equal(row.mode, 'memory')
    assert.deepEqual(row.verifiedApis, Object.keys(row.verificationTypes))
    assert.deepEqual(row.modules, [...new Set(row.verifiedApis.map(key => key.split('.')[0]))])
  }
  for (const [label, module] of [['namespace', 'node:fs.promises'], ['standalone', 'node:fs/promises']]) {
    const generator = byName['generators-' + label].verificationTypes
    const actions = byName['operations-' + label].verificationTypes
    for (const key of ['watch', 'glob']) {
      const proto = module + '.' + key + '.prototype'
      assert.equal(generator[proto], 'value')
      assert.equal(generator[proto + '.next'], 'call')
      assert.equal(generator[proto + '.throw'], 'error')
      assert.equal(generator[proto + '[Symbol.asyncDispose]'], 'call')
    }
    assert.equal(actions[module + '.readlink'], 'call')
    assert.equal(actions[module + '.rename'], 'call')
  }
  for (const name of ['ReadStream', 'FileReadStream', 'WriteStream', 'FileWriteStream', 'Utf8Stream']) {
    const type = 'node:fs.' + name
    const events = byName['events-' + name].verificationTypes
    assert.equal(events[type], 'constructor')
    assert.equal(events[type + '.prototype.on'], 'event')
    if (name === 'Utf8Stream') continue
    assert.equal(byName['static-' + name].verificationTypes[type + '.fromWeb'], 'call')
    if (name.endsWith('WriteStream')) {
      assert.equal(byName['write-' + name].verificationTypes[type + '.prototype.pipe'], 'error')
    } else {
      const protocol = type + '.prototype[Symbol.for("Stream.toAsyncStreamable")]'
      assert.equal(byName['operators-' + name].verificationTypes[protocol], 'error')
    }
  }
  assert.ok(Object.values(byName.constants.verificationTypes).every(type => type === 'value'))
})

// 真实原生模块逐项查证路径，每个脚本使用各自的临时工作目录和进程。
test('fileReviewMatchesNativeFiles', async () => {
  const cases = fileReviewCases()
  const probes = reflectionCases(['node:fs', 'node:fs/promises'])
  const rows = await executeSuite(new NodeReferenceAdapter(), [...probes, ...cases])
  const reference = mergeReflection(rows)
  assert.deepEqual(reference.errors, [])
  for (const item of cases) {
    for (const path of item.verifiedApis) assert.ok(Object.hasOwn(reference.apis, path), path)
  }
  for (const result of rows.slice(probes.length)) {
    assert.equal(result.status, 'pass', result.id + ' ' + result.error?.message)
    assert.equal(result.value, 'ok')
    assert.equal(result.stderr, '')
    assert.equal(result.stdout, '')
  }
})
