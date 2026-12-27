import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { declarationReport } from '../declarations.mjs'
import { compareGlobalMembers, globalMembersMarkdown, writeGlobalMembers } from '../global-members.mjs'
import { compareReflection } from '../reflect.mjs'
import { writeReport } from '../report.mjs'

const path = 'global.Sample.prototype.encode'
const alias = 'node:util.Sample.prototype.encode'
const symbol = 'global.Sample[Symbol.iterator]'
const method = { kind: 'function', arity: 1, depth: 0 }
const snapshot = {
  modules: { 'node:util': { available: true, kind: 'object', cjs: true, esm: true } },
  apis: { [alias]: { ...method, module: 'node:util' } },
  globalMembers: {
    roots: { Sample: true },
    records: {
      'Sample.prototype.encode': method,
      'Sample[Symbol.iterator]': method,
      'Sample.VALUE': { kind: 'number', depth: 0, value: 1 },
      'Sample.prototype.read': { kind: 'accessor', get: true, set: false, depth: 1 },
    },
  },
}
const result = id => ({ id, status: 'pass' })
const sample = (id, types = { [path]: 'call' }) => ({
  id, modules: ['global'], apis: Object.keys(types), globalVerificationTypes: types,
})
const passed = test => ({
  ...test, status: 'PASS', reference: result(test.id), target: result(test.id),
})

async function write(t, tests) {
  const directory = await mkdtemp(join(tmpdir(), 'global-operations-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const results = tests.map(test => result(test.id))
  const report = await writeReport(directory, {
    reference: snapshot, target: snapshot, comparison: compareReflection(snapshot, snapshot),
    tests, referenceResults: results, targetResults: results,
  })
  return { directory, report }
}

// 原结构和主清单不随操作登记改变。多个操作保留每个样本，一个成员只统计一次。
test('globalOperationsPreserveStructureAndArchiveEvidence', async t => {
  const { directory, report } = await write(t, [
    sample('normal', { [path]: 'call', [symbol]: 'error', 'global.Sample.VALUE': 'value' }),
    ...['constructor', 'getter', 'setter', 'event', 'error'].map(type => sample(type, { [path]: type })),
  ])
  assert.deepEqual(Object.keys(report.apis), [alias])
  const read = name => readFile(join(directory, name), 'utf8')
  const archived = JSON.parse(await read('compatibility.json'))
  assert.deepEqual(archived.tests[0].globalVerificationTypes, report.tests[0].globalVerificationTypes)
  const target = structuredClone(snapshot)
  target.globalMembers.records['Sample.prototype.encode'].arity = 2
  const metadata = { selection: ['normal'] }
  const output = await writeGlobalMembers(directory, snapshot, target, metadata, archived.tests)
  const stored = JSON.parse(await read('global-members.json'))
  assert.deepEqual(output, stored)
  assert.deepEqual(stored.summary, compareGlobalMembers(snapshot, target).summary)
  assert.equal(stored.filtered, true)
  assert.deepEqual(stored.operations.all, {
    total: 4, operation: 1, value: 1, restricted: 1, unverified: 0, untested: 1,
  })
  assert.equal(stored.operations.globalOnly.total, 3)
  assert.equal(stored.operations.linked.operation, 1)
  const item = stored.rows.find(row => row.id === path)
  assert.equal(item.status, 'PARTIAL')
  assert.deepEqual(item.evidence.map(row => row.operation), ['call', 'constructor', 'getter', 'setter', 'event', 'error'])
  const markdown = await read('global-members.md')
  assert.match(markdown, /筛选后的用例/)
  assert.match(markdown, /call normal default PASS 已核验/)
  assert.match(markdown, /仅拒绝/)
})

// 根入口、其他模块、拼写错误和未经声明的操作均不能成为全局成员记录。
test('globalOperationsRequireDeclaredReferencePaths', async t => {
  for (const types of [null, [], {}, { [path]: 'structure' }, { [alias]: 'call' },
    { 'global.Sample': 'constructor' }, { 'global.Sample.prototype.missing': 'call' }]) {
    await assert.rejects(write(t, [{ ...sample('invalid'), apis: Object.keys(types ?? {}), globalVerificationTypes: types }]),
      /globalVerificationTypes/)
  }
  await assert.rejects(write(t, [{ ...sample('invalid'), apis: [] }]), /globalVerificationTypes/)
  await assert.rejects(write(t, [{ ...sample('invalid'), verifiedApis: [path] }]), /globalVerificationTypes/)
})

// 回放历史快照、筛选运行或核验失败时，不能由同名模块、结构通过或任一端成功补足操作。
test('globalOperationsDoNotInheritResults', () => {
  const valid = passed(sample('active'))
  const previous = compareGlobalMembers(snapshot, snapshot, {}, [
    passed({ id: 'name', apis: [path, alias], verifiedApis: [alias], verificationTypes: { [alias]: 'call' } }),
    { ...valid, category: 'structure' }, { ...valid, apis: [alias] }, { ...valid, category: 'boundary' },
  ])
  assert.equal(previous.operations.all.untested, 4)
  delete previous.operations
  for (const row of previous.rows) {
    delete row.evidence
    delete row.outcome
  }
  assert.match(globalMembersMarkdown(previous), /无本次证据/)
  for (const change of [{ status: 'FAIL' }, { reference: { status: 'fail' } }, { target: null }]) {
    const output = compareGlobalMembers(snapshot, snapshot, {}, [{ ...valid, ...change }])
    assert.equal(output.operations.all.unverified, 1)
    assert.equal(output.operations.all.operation, 0)
    assert.equal(output.rows.find(row => row.id === path).evidence[0].verified, false)
  }
})

// 资料表要求同批同路径的双端操作证据，不接受同名用例在另一批中的结论。
test('declarationsRecheckGlobalEvidenceAgainstTheCurrentRun', () => {
  const entry = passed(sample('probe'))
  const globals = compareGlobalMembers(snapshot, snapshot, {}, [entry])
  const outcome = (item, source = globals) => declarationReport(
    { apis: snapshot.apis, tests: [item] }, { apis: { [path]: { kind: 'method' } } }, { globals: source },
  ).rows[0].outcome
  assert.equal(outcome(entry), 'operation')
  assert.equal(outcome({ ...entry, status: 'FAIL' }), 'structure')
  assert.equal(outcome({ ...entry, globalVerificationTypes: { [path]: 'error' } }), 'structure')
  assert.equal(outcome(entry, compareGlobalMembers(snapshot, snapshot)), 'structure')
})
