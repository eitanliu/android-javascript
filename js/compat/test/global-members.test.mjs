import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { compareGlobalMembers, inspectGlobalMembers, writeGlobalMembers } from '../global-members.mjs'
import { compareReflection, mergeReflection, reflectionCases } from '../reflect.mjs'

// 同一个 global 探测返回两份独立数据。额外元数据不改变原有 API 条目、分母或比较结果。
test('globalProbeKeepsOriginalApiPaths', async () => {
  const probes = reflectionCases([])
  assert.deepEqual(probes.map(test => test.id), ['reflect/global'])
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  const value = await new AsyncFunction('require', probes[0].source)(id => {
    assert.equal(id, 'node:process')
    return process
  })
  const snapshot = mergeReflection([{ id: probes[0].id, status: 'pass', value }])
  const { globalMembers, ...original } = snapshot
  assert.deepEqual(snapshot.errors, [])
  assert.equal(globalMembers.records['Buffer.from'].arity, Buffer.from.length)
  assert.equal(globalMembers.records['AbortController.prototype.signal'].get, true)
  assert.equal(globalMembers.records['URL.prototype.toString'].depth, 0)
  assert.ok(globalMembers.records['setTimeout[Symbol.for("nodejs.util.promisify.custom")]'])
  assert.ok(Object.keys(original.apis).every(path => /^global\.[^.]+$/.test(path)))
  assert.deepEqual(compareReflection(snapshot, original), compareReflection(original, original))
})

// 合成原型包含遮蔽属性、只读访问器和非公开符号。收集器不能执行 getter 或读取通用语言原型。
test('memberProbeReadsOnlyPublicDescriptors', () => {
  const code = `
    class Base {
      static parse(x) {}
      static get risky() { throw Error('unexpected static getter') }
      get label() { throw Error('unexpected getter') }
      print() {}
      _private() {}
      [Symbol.for('nodejs.internal.hidden')]() {}
      [Symbol.iterator]() {}
    }
    globalThis.Fixture = class Fixture extends Base { print(value) {} }
    globalThis.Problem = new Proxy(function () {}, { ownKeys() { throw Error('not visible') } })
    Object.defineProperty(globalThis, 'lazy', { get() { throw Error('unexpected global getter') } })
    JSON.stringify((${inspectGlobalMembers.toString()})(['Fixture', 'lazy', 'Problem']))
  `
  const { roots, records, unavailable } = JSON.parse(runInNewContext(code))
  assert.equal(roots.Fixture, true)
  assert.equal(roots.lazy, undefined)
  assert.deepEqual(unavailable, ['Problem'])
  assert.equal(records['Fixture.parse'].depth, 1)
  assert.equal(records['Fixture.risky'].get, true)
  assert.equal(records['Fixture.prototype.label'].set, false)
  assert.equal(records['Fixture.prototype.print'].depth, 0)
  assert.equal(records['Fixture.prototype.print'].arity, 1)
  assert.equal(records['Fixture.prototype[Symbol.iterator]'].depth, 1)
  for (const name of ['Fixture.call', 'Fixture.prototype.toString', 'Fixture.prototype._private']) {
    assert.equal(records[name], undefined)
  }
  assert.doesNotMatch(JSON.stringify(records), /hidden/)
})

function samples() {
  const apis = {
    'node:sys.TextEncoder.prototype.encode': { module: 'node:sys', tests: ['sample'] },
    'node:util.TextEncoder.prototype.encode': { module: 'node:util' },
    'node:crypto.subtle.encrypt': { module: 'node:crypto' },
    'node:crypto.webcrypto.getRandomValues': { module: 'node:crypto' },
  }
  const method = { kind: 'function', arity: 1, depth: 0 }
  const globalMembers = {
    roots: { TextEncoder: true, Crypto: true, SubtleCrypto: true, Example: true },
    records: {
      'TextEncoder.prototype.encode': method,
      'Crypto.prototype.getRandomValues': method,
      'SubtleCrypto.prototype.encrypt': method,
      'Example.ZERO': { kind: 'number', depth: 0, value: 0 },
      'Example.prototype.label': { kind: 'accessor', depth: 1, get: true, set: false },
    },
  }
  return { apis, globalMembers }
}

// 模块别名提供定位信息，不能补全目标端缺少的成员，更不能继承命名模块的测试结果。
test('memberComparisonDoesNotPromoteAliases', () => {
  const source = samples()
  const target = samples()
  const { records } = target.globalMembers
  delete records['TextEncoder.prototype.encode']
  records['Example.ZERO'].value = 3
  records['Example.prototype.label'].depth = 0
  records['Example.extra'] = { kind: 'string', depth: 0, value: 'local' }
  const report = compareGlobalMembers(source, target)
  const byId = new Map(report.rows.map(row => [row.id, row]))
  const missing = byId.get('global.TextEncoder.prototype.encode')
  assert.equal(missing.status, 'MISSING')
  assert.deepEqual(missing.modulePaths, ['node:sys.TextEncoder.prototype.encode', 'node:util.TextEncoder.prototype.encode'])
  assert.equal(missing.tests, undefined)
  assert.deepEqual(byId.get('global.Crypto.prototype.getRandomValues').modulePaths, ['node:crypto.webcrypto.getRandomValues'])
  assert.deepEqual(byId.get('global.SubtleCrypto.prototype.encrypt').modulePaths, ['node:crypto.subtle.encrypt'])
  assert.deepEqual(byId.get('global.Example.ZERO').differences, ['value'])
  assert.deepEqual(byId.get('global.Example.prototype.label').differences, ['depth'])
  assert.equal(report.roots.Example.inherited, 1)
  assert.equal(report.summary.total, Object.keys(source.globalMembers.records).length)
  assert.deepEqual(report.extra.map(row => row.id), ['global.Example.extra'])
})

// 历史快照无数据时标记未探测，不能从模块报告推断当前全局状态。写入只产生独立报告。
test('absentSnapshotsRemainUntested', async t => {
  const source = samples()
  const prior = { apis: source.apis }
  const directory = await mkdtemp(join(tmpdir(), 'global-members-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeGlobalMembers(directory, source, prior, { referenceVersion: 'test' })
  assert.deepEqual((await readdir(directory)).sort(), ['global-members.json', 'global-members.md'])
  const report = JSON.parse(await readFile(join(directory, 'global-members.json'), 'utf8'))
  assert.equal(report.summary.missing, 0)
  assert.equal(report.summary.untested, report.summary.total)
  assert.equal(report.probes.target, false)
  assert.match(await readFile(join(directory, 'global-members.md'), 'utf8'), /未探测/)
  assert.deepEqual(compareGlobalMembers(prior, source).extra, [])
  const target = samples()
  target.globalMembers.unavailable = ['Example']
  assert.equal(compareGlobalMembers(source, target).roots.Example.untested, 2)
})
