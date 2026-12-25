import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite, validateCases } from '../protocol.mjs'
import { writeSurface } from '../check-surface.mjs'
import { surfaceCases } from '../surface.mjs'

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const tests = await surfaceCases()
const byModule = name => tests.find(item => item.modules[0] === name)
const execute = (item, api) => new AsyncFunction('require', item.source)(() => api)
const result = (id, values) => ({ id, status: 'pass', value: JSON.stringify(values), returnType: 'object', exitCode: 0 })

async function directory(t) {
  const folder = await mkdtemp(join(tmpdir(), 'surface-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  return folder
}

// 固定清单只决定核验哪些操作。实际签名、继承与属性行为全部来自当次原生进程。
test('surfaceExercisesFrozenPathsOnNode', async t => {
  validateCases(tests)
  const ids = tests.flatMap(item => item.apis)
  assert.equal(ids.length, 454)
  assert.equal(new Set(ids).size, ids.length)
  for (const item of tests) {
    assert.equal(item.category, 'structure')
    assert.deepEqual(item.verifiedApis, item.apis)
    assert.deepEqual(Object.keys(item.surfaceChecks), item.apis)
    assert.ok(item.apis.every(id => ['signature', 'descriptor', 'prototype'].includes(item.verificationTypes[id])))
  }
  const entries = await executeSuite(new NodeReferenceAdapter(), tests)
  const folder = await directory(t)
  const report = await writeSurface(folder, {
    tests, referenceResults: entries, targetResults: entries.toReversed(),
  })
  assert.equal(report.summary.total, ids.length)
  assert.equal(report.summary.matched, ids.length)
  assert.equal(report.evidence.length, ids.length)
  assert.ok(report.rows.every(row => row.reference.signature !== null))
  const payload = JSON.parse(await readFile(join(folder, 'structure-evidence.json'), 'utf8'))
  assert.deepEqual(payload.rows, report.rows)
  assert.equal(payload.source.status, 'PARTIAL')
  for (const row of payload.rows) {
    assert.ok(!Object.hasOwn(row.reference, 'env'))
    if (row.checks.includes('entry')) assert.equal(typeof row.reference.entry, 'string')
  }
})

// 在替身上改变参数个数，校验连续 bind 反演的结果；业务函数、函数元数据取值器均不可执行。
test('surfaceBindsWithoutCallingFunctionsOrGetters', async () => {
  const item = byModule('node:diagnostics_channel')
  let called = 0
  function trap() {
    called++
    throw Error('unexpected invocation')
  }
  class Channel {
    publish(a, b, c) { trap() }
    unsubscribe() { trap() }
    unbindStore() { trap() }
  }
  Object.defineProperty(Channel.prototype.unbindStore, 'length', { get: trap })
  const api = { Channel, get env() { return trap() } }
  const first = await execute(item, api)
  assert.deepEqual(first['node:diagnostics_channel.Channel.prototype.publish'].signature, [3, 2, 1, 0, 0])
  assert.deepEqual(first['node:diagnostics_channel.Channel.prototype.unsubscribe'].signature, [0, 0])
  assert.equal(first['node:diagnostics_channel.Channel.prototype.unbindStore'].unavailable, 'function metadata')
  Object.defineProperty(api, 'Channel', { get: trap })
  const blocked = await execute(item, api)
  assert.ok(Object.values(blocked).every(sample => sample.unavailable === 'accessor'))
  assert.equal(called, 0)
})

// 副本上的写入、删除、枚举和临时遮蔽均不污染被测对象。访问器不能被读写。
test('surfaceProbesOnlyPrivateReceivers', async () => {
  let accessed = 0
  class Base {
    get name() { accessed++ }
    set name(value) { accessed++ }
  }
  class AssertionError extends Base {}
  const previous = Object.getOwnPropertyDescriptors(Base.prototype)
  const names = await execute(byModule('node:assert'), { AssertionError })
  assert.deepEqual(names['node:assert.AssertionError.prototype.name'].prototype, {
    hops: 2, identity: true, written: null, shadowed: true, restored: true,
  })
  assert.deepEqual(Object.getOwnPropertyDescriptors(Base.prototype), previous)
  const object = Object.create(null)
  Object.defineProperty(object, 'active', { get() { accessed++ }, set(value) { accessed++ } })
  const snapshot = Object.getOwnPropertyDescriptors(object)
  const data = await execute(byModule('node:domain'), object)
  assert.deepEqual(data['node:domain.active'].descriptor, {
    data: false, enumerable: false, writable: null, redefined: false, deleted: false,
  })
  assert.deepEqual(Object.getOwnPropertyDescriptors(object), snapshot)
  assert.equal(accessed, 0)
})

// 模块传输通过也可能有单个路径不一致、不可观察或未传回。其他路径的结论不受牵连。
test('surfaceComparesEachPathAndRejectsMissingData', async t => {
  const folder = await directory(t)
  const item = byModule('node:diagnostics_channel')
  const [first, second, third] = item.apis
  const expected = Object.fromEntries(item.apis.map(id => [id, { signature: [1, 0, 0] }]))
  const compare = targetResults => writeSurface(folder, {
    tests: [item], referenceResults: [result(item.id, expected)], targetResults,
  })
  const actual = await compare([result(item.id, {
    [first]: { signature: [0, 0] }, [second]: expected[second], [third]: { unavailable: 'accessor' },
  })])
  assert.deepEqual(actual.rows.map(row => row.status), ['PARTIAL', 'PASS', 'UNTESTED'])
  assert.deepEqual(actual.evidence.map(row => row.status), ['PARTIAL', 'PASS', 'UNTESTED'])
  assert.equal(actual.summary.different, 1)
  assert.equal(actual.summary.matched, 1)
  assert.equal(actual.summary.untested, 1)
  assert.equal((await compare([])).summary.errors, 3)
  assert.equal((await compare([result(item.id, {})])).summary.errors, 3)
  assert.equal((await compare([{ ...result(item.id, expected), status: 'timeout' }])).summary.errors, 3)
  const malformed = await compare([result(item.id, { ...expected, [first]: { signature: [1, 1] } })])
  assert.equal(malformed.summary.errors, 1)
  assert.equal(malformed.summary.matched, 2)
})
