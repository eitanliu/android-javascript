import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { iterModuleCases } from '../iter-modules.mjs'
import { iterNamespaceCases } from '../iter-namespace.mjs'
import { iterPushCases } from '../iter-push.mjs'
import { iterReport, writeIterReport } from '../iter-report.mjs'
import { streamIteratorFlag } from '../protocol.mjs'
import { compareReflection } from '../reflect.mjs'
import { writeReport } from '../report.mjs'

const reference = {
  modules: { 'node:module': { kind: 'function', available: true } },
  apis: { 'node:module.isBuiltin': { module: 'node:module', kind: 'function' } },
}
const key = 'node:stream/iter.bytes'
const alias = 'node:stream/iter.Stream.bytes'
const example = {
  id: 'behavior/iter-bytes', filename: 'bytes.cjs', category: 'behavior', flags: [streamIteratorFlag],
  modules: ['node:stream/iter'], apis: [key], iterVerificationTypes: { [key]: 'call' },
}

function checked(item, value = 'ok') {
  const record = { id: item.id, status: 'pass', value, exitCode: 0, stdout: '', stderr: '' }
  return { ...item, status: 'PASS', reference: record, target: { ...record } }
}

async function fixture(t, tests) {
  const directory = await mkdtemp(join(tmpdir(), 'iter-report-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const results = tests.map(entry => checked(entry).reference)
  const report = await writeReport(directory, {
    reference, target: reference, comparison: compareReflection(reference, reference),
    tests, metadata: { selection: ['node:stream/iter'] }, referenceResults: results, targetResults: results,
  })
  return { directory, report }
}

// 复核只使用双端对照结果，原生清单及结构分母不随实验模式扩张。
test('iterReportKeepsTheDefaultSurface', async t => {
  const { directory, report } = await fixture(t, [example])
  assert.deepEqual(Object.keys(report.apis), Object.keys(reference.apis))
  assert.deepEqual(report.tests[0].iterVerificationTypes, { [key]: 'call' })
  assert.equal(report.tests[0].verifiedApis, undefined)
  const data = await writeIterReport(directory, report)
  assert.equal(data.filtered, true)
  assert.equal(data.rows.find(row => row.id === key).operation, 'call')
  assert.equal(data.rows.find(row => row.id === alias).operation, 'untested')
  assert.equal(data.summary.structure, 0)
  assert.equal(data.defaultMode, null)
  assert.match(await readFile(join(directory, 'iter-report.md'), 'utf8'), /筛选运行/)
  const saved = JSON.parse(await readFile(join(directory, 'iter-report.json'), 'utf8'))
  assert.equal(saved.rows.find(row => row.id === key).tests[0].id, example.id)
})

// 两种加载顺序须分别核对原断言的完整返回。命名空间结构和同一函数引用不证明已调用。
test('moduleAssertionsIdentifyIterStructureOnly', () => {
  const [disabled, streamFirst, zlibFirst] = iterModuleCases()
  const value = JSON.stringify([['stream/iter', 38], ['zlib/iter', 16]])
  const tests = [checked(disabled), checked(streamFirst, value), checked(zlibFirst, value)]
  const data = iterReport({ tests })
  assert.equal(data.defaultMode.verified, true)
  assert.equal(data.modules['node:stream/iter'].total, 38)
  assert.equal(data.modules['node:zlib/iter'].total, 16)
  assert.equal(data.groups.alias.total, 29)
  assert.equal(data.groups.factory.total, 3)
  assert.equal(data.summary.structure, data.rows.length)
  assert.equal(data.summary.untested, data.rows.length)
  assert.equal(data.rows.find(row => row.id === alias).aliasOf, key)
  assert.deepEqual(data.rows.find(row => row.id === alias).structureSources, [streamFirst.id])
  assert.equal(data.rows.find(row => row.id.endsWith('.SyncShare.fromSync')).owner, 'node:stream/iter.SyncShare')
  delete tests[1].iterVerificationTypes
  assert.equal(iterReport({ tests }).summary.structure, 0)
})

// 缺少启动条件、仅关联、跳过、平台差异与错误路径均不能计为正向操作。
test('iterOutcomesRequireExplicitTwoSidedEvidence', () => {
  function decision(test) {
    return iterReport({ tests: [test] }).rows.find(row => row.id === key).operation
  }
  assert.equal(decision(checked({ ...example, iterVerificationTypes: undefined })), 'untested')
  assert.equal(decision(checked({ ...example, flags: [] })), 'unverified')
  assert.equal(decision({ ...checked(example), target: { status: 'error' } }), 'unverified')
  assert.equal(decision({ ...checked(example), status: 'SKIP' }), 'untested')
  assert.equal(decision({ ...checked(example), status: 'PLATFORM_LIMITED' }), 'limited')
  assert.equal(decision(checked({ ...example, iterVerificationTypes: { [key]: 'error' } })), 'error')
  assert.equal(decision(checked({ ...example, iterVerificationTypes: { [key]: 'value' } })), 'value')
})

// 拒绝未声明的路径、错用类别和污染常规操作的记录。
test('iterReportRejectsInvalidDeclarations', async t => {
  for (const fields of [null, {}, [], { [key]: 'pass' }, { 'node:stream.Readable': 'call' }]) {
    await assert.rejects(fixture(t, [{ ...example, iterVerificationTypes: fields }]), /iterVerificationTypes/)
  }
  await assert.rejects(fixture(t, [{ ...example, flags: [] }]), /iterVerificationTypes/)
  await assert.rejects(fixture(t, [{ ...example, verifiedApis: [key] }]), /iterVerificationTypes/)
  for (const fields of [{ 'node:stream/iter.unknown': 'call' }, { 'node:stream/iter.shareProtocol': 'call' }, { [key]: 'structure' }]) {
    assert.throws(() => iterReport({ tests: [checked({ ...example, iterVerificationTypes: fields })] }), /无效的实验流证据/)
  }
})

// 每个别名都必须在自身路径显式登记。命名空间和协议符号不能冒充可调用函数。
test('iterNamespaceUsesIndependentPaths', () => {
  const cases = [...iterNamespaceCases(), ...iterPushCases()]
  const data = iterReport({ tests: cases.map(item => checked(item)) })
  for (const row of data.rows) {
    if (row.group === 'alias' || row.kind === 'namespace') {
      assert.equal(row.operation, row.kind === 'function' ? 'call' : 'value', row.id)
    }
    if (row.group === 'factory') assert.equal(row.operation, 'untested', row.id)
    assert.equal(row.structureSources.length, 0)
  }
})
