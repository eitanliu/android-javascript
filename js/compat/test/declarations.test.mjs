import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { declarationReport, writeDeclarations } from '../declarations.mjs'

const metadata = {
  referenceVersion: 'v24.24.0', targetVersion: 'engine', platform: 'android', arch: 'arm64-v8a',
  generatedAt: '2026-01-01T00:00:00.000Z',
}
const module = { kind: 'module', sources: ['doc/api/test.md'] }
const typed = { kind: 'class', sources: ['@types/node/test.d.ts'], signatures: ['new (s: "a,b"): Item'] }
const docs = { kind: 'function', sources: ['doc/api/test.md'], syntax: ['run(x)'], added: ['v25.0.0'] }
const shape = { status: 'PASS', reference: { kind: 'function' }, target: { kind: 'function' } }
function execution(id, paths, overrides = {}) {
  return {
    id, apis: paths, status: 'PASS', reference: { status: 'pass' }, target: { status: 'pass' }, ...overrides,
  }
}
const find = (data, id) => data.rows.find(row => row.id === id)

// 资料路径与反射路径各有独立分母。同名、仅关联和目标额外成员都不能推断实现。
test('declarationsPreserveIndependentSets', () => {
  const sources = {
    modules: { 'node:test': module },
    events: { 'node:test.event.sample': { kind: 'event', sources: ['doc/api/test.md'] } },
    apis: {
      'node:test.same': typed, 'node:test.other': docs, 'node:test.Box.prototype.read': docs,
      'node:test.Hint': typed,
    },
  }
  const report = {
    metadata, apis: { 'node:test.same': { ...shape, status: 'MISSING', target: null }, 'node:other.read': shape },
    extra: ['node:test.Hint'], tests: [execution('plain', ['node:test.other', 'node:other.read'])],
  }
  const prior = structuredClone({ report, sources })
  const data = declarationReport(report, sources)
  assert.deepEqual({ report, sources }, prior)
  assert.equal(data.summary.reflection, 2)
  assert.equal(data.summary.declarations, 4)
  assert.equal(data.summary.sameName, 1)
  assert.equal(data.summary.sourceOnly, 3)
  assert.equal(data.summary.reflectionOnly, 1)
  assert.equal(data.summary.events, 1)
  assert.equal(find(data, 'node:test.same').reflection.status, 'MISSING')
  assert.equal(find(data, 'node:test.same').outcome, 'structure')
  assert.equal(find(data, 'node:test.other').outcome, 'linked')
  assert.equal(find(data, 'node:test.Hint').category, 'typeDeclaration')
  assert.equal(find(data, 'node:test.Hint').outcome, 'pending')
  assert.equal(find(data, 'node:test.Box.prototype.read').outcome, 'pending')
  assert.deepEqual(data.reflectionOnly.map(row => row.id), ['node:other.read'])
})

// 同一模块或另一模块中的已验证方法，不能提升文档重定位项和全局同名候选。
test('declarationsKeepRelatedEvidenceSeparate', () => {
  const original = 'node:stream/web.from'
  const destination = 'node:stream/web.ReadableStream.from'
  const global = 'global.ReadableStream.from'
  const test = execution('stream', [destination], {
    verifiedApis: [destination], verificationTypes: { [destination]: 'call' },
  })
  const report = { metadata, apis: { [destination]: shape }, tests: [test] }
  const data = declarationReport(report, { apis: { [original]: docs, [global]: docs } }, {
    globals: { rows: [{ id: global, ...shape, modulePaths: [destination] }] },
  })
  assert.equal(find(data, original).outcome, 'pending')
  assert.equal(find(data, original).crossPath.outcome, 'operation')
  assert.equal(find(data, global).outcome, 'structure')
  assert.deepEqual(find(data, global).modulePaths, [destination])
  assert.equal(data.summary.byCrossPathOutcome.operation, 1)
})

// 全局访问器和继承方法只在附表有同批双端证据时关联，不能把访问器写成顶层导出。
test('declarationsMatchGlobalInstanceReceivers', () => {
  for (const [id, path, type] of [
    ['global.language', 'global.Navigator.prototype.language', 'getter'],
    ['global.NodeEventTarget.prototype.on', 'global.MessagePort.prototype.on', 'event'],
  ]) {
    const probe = execution('behavior/instance', [path], { globalVerificationTypes: { [path]: type } })
    const row = { id: path, ...shape, evidence: [{ id: probe.id, operation: type, verified: true }] }
    const run = () => find(declarationReport({ metadata, apis: {}, tests: [probe] }, { apis: { [id]: docs } },
      { globals: { rows: [row] } }), id)
    assert.equal(run().outcome, 'pending')
    assert.equal(run().crossPath.id, path)
    assert.equal(run().crossPath.outcome, 'operation')
    probe.target.status = 'fail'
    assert.equal(run().crossPath.outcome, 'structure')
    probe.target.status = 'pass'
    row.evidence[0].id = 'previous-run'
    assert.equal(run().crossPath.outcome, 'structure')
  }
})

// 子进程 process 成员必须由对应的已授权脚本证明，父端同名方法和普通会话都不能记为调用。
test('declarationsKeepProcessIpcOnChild', () => {
  const id = 'node:process.channel.ref'
  const child = execution('integration/fork-child', [id], {
    category: 'integration', mode: 'fork', sourceVerificationTypes: { [id]: 'call' },
  })
  const run = overrides => find(declarationReport(
    { metadata, apis: {}, tests: [{ ...child, ...overrides }] }, { apis: { [id]: docs } },
  ), id)
  assert.equal(run().category, 'conditional')
  assert.equal(run().outcome, 'operation')
  assert.deepEqual(run().tests[0].receiver, { entry: 'child.cjs', role: 'ipc-child' })
  assert.equal(run({ mode: 'default' }).outcome, 'linked')
  assert.equal(run({ id: 'integration/fork-advanced' }).outcome, 'linked')
  assert.equal(run({ verifiedApis: [id], verificationTypes: { [id]: 'call' }, sourceVerificationTypes: {} }).outcome, 'linked')
})

// 独立资料用例按具体测试和原路径核验，双端失败、过滤和未声明的方法不算通过。
test('declarationsRequireBothExecutionsAndExactPaths', () => {
  const id = 'node:punycode.ucs2.decode'
  const source = { apis: { [id]: docs, 'node:punycode.ucs2.encode': docs } }
  const sample = execution('behavior/source-punycode-ucs2-roundtrip', [id])
  const run = tests => declarationReport({ metadata, apis: {}, tests }, source)
  assert.equal(find(run([sample]), id).outcome, 'operation')
  assert.equal(find(run([sample]), id).category, 'tested')
  assert.equal(find(run([sample]), 'node:punycode.ucs2.encode').outcome, 'pending')
  assert.equal(find(run([{ ...sample, target: { status: 'fail' } }]), id).outcome, 'linked')
  assert.equal(find(run([{ ...sample, status: 'PLATFORM_LIMITED' }]), id).outcome, 'linked')
  assert.equal(find(run([{ ...sample, category: 'structure' }]), id).outcome, 'linked')
  assert.equal(find(run([]), id).outcome, 'pending')
})

// 工厂只验证实例获取。方法需双方在同一路径上标记实际操作，属性描述符和不同接收者不能互相替代。
test('declarationsTraceFactoryReceivers', () => {
  const owner = 'node:fs.FSWatcher'
  const member = owner + '.prototype.ref'
  const sources = { apis: { [owner]: typed, [member]: docs } }
  const report = { metadata, apis: {}, tests: [] }
  const sample = execution('behavior/returned-files', [owner, member])
  const observation = (id, operation) => ({
    id, owner, route: 'fs.watch()', testId: sample.id, status: 'PASS', operation,
    reference: { placement: 'prototype', operation }, target: { placement: 'prototype', operation },
  })
  const rows = [observation(owner, 'factory'), observation(member, 'call')]
  const run = () => declarationReport(report, sources, { returned: { rows, probes: [sample] } })
  assert.equal(find(run(), owner).outcome, 'factory')
  assert.equal(find(run(), member).outcome, 'operation')
  rows[1].status = 'DIFFERENCE'
  rows[1].differences = ['placement']
  rows[1].reference.kind = rows[1].target.kind = 'method'
  rows[1].target.placement = 'inherited'
  assert.equal(find(run(), member).outcome, 'operation')
  assert.equal(find(run(), member).returned[0].status, 'DIFFERENCE')
  rows[1].differences = ['kind']
  assert.equal(find(run(), member).outcome, 'structure')
  rows[1].target.operation = null
  assert.equal(find(run(), member).outcome, 'structure')
  sample.target.status = 'fail'
  assert.equal(find(run(), owner).outcome, 'structure')
  sample.apis = []
  assert.equal(find(run(), owner).category, 'factoryCandidate')
  assert.equal(find(run(), owner).outcome, 'pending')
})

// bigint 时间字段归属实际取得的 BigIntStats，不能把纳秒值记录到普通 Stats。
test('declarationsKeepNanosecondsOnBigIntStats', () => {
  const id = 'node:fs.Stats.prototype.mtimeNs'
  const owner = 'node:fs.BigIntStats'
  const path = owner + '.prototype.mtimeNs'
  const sample = execution('behavior/returned-files', [owner, path])
  const row = {
    id: path, owner, route: 'fs.promises.stat(path, { bigint: true })', testId: sample.id,
    status: 'PASS', operation: 'value',
    reference: { placement: 'own', operation: 'value' }, target: { placement: 'own', operation: 'value' },
  }
  const run = () => find(declarationReport({ metadata, apis: {}, tests: [] }, { apis: { [id]: docs } },
    { returned: { rows: [row], probes: [sample] } }), id)
  assert.equal(run().outcome, 'pending')
  assert.equal(run().crossPath.id, path)
  assert.equal(run().crossPath.outcome, 'value')
  sample.target.status = 'fail'
  assert.equal(run().crossPath.outcome, 'structure')
})

// 条件模块只接受显式启动记录。压缩转换的文档位置和实际命名空间保持独立。
test('declarationsDistinguishConditionalModules', () => {
  const id = 'node:stream/iter.from'
  const original = 'node:zlib.compressGzip'
  const codec = 'node:zlib/iter.compressGzip'
  const t = execution('iter', [], {
    flags: ['--experimental-stream-iter'], iterVerificationTypes: { [id]: 'call', [codec]: 'call' },
  })
  const rows = [id, codec].map(path => ({ id: path, tests: [{ id: t.id, type: 'call', verified: true }] }))
  const run = () => declarationReport({ metadata, apis: {}, tests: [t] },
    { apis: { [id]: docs, [original]: docs } }, { iterators: { rows } })
  assert.equal(find(run(), id).outcome, 'operation')
  assert.equal(find(run(), original).outcome, 'pending')
  assert.equal(find(run(), original).crossPath.outcome, 'operation')
  t.flags = []
  assert.equal(find(run(), id).outcome, 'pending')
  assert.equal(find(run(), original).crossPath.outcome, 'pending')
})

// 返回对象字段与顶层同名路径不等价。标准流编号的实测也仅归入实际入选的路径。
test('declarationsKeepSecondaryAndDescriptorEvidenceScoped', () => {
  const requested = 'node:url.pathname'
  const accessed = 'node:url.Url.prototype.pathname'
  const stdout = 'node:process.stdout.fd'
  const stderr = 'node:process.stderr.fd'
  const tests = [
    execution('behavior/secondary-url-record', [requested, accessed]),
    execution('behavior/process-fds-default', [stdout]),
  ]
  const apis = { [requested]: docs, [stdout]: typed, [stderr]: typed }
  const data = declarationReport({ metadata, apis: {}, tests }, { apis })
  assert.equal(find(data, requested).outcome, 'linked')
  assert.equal(find(data, requested).crossPath.outcome, 'value')
  assert.equal(find(data, stdout).outcome, 'value')
  assert.equal(find(data, stderr).outcome, 'pending')
})

// 旧目录缺附表时仍可重算。过期版本不计证据，损坏的输入会明确失败。
test('declarationsPersistExactDataAndCheckSupplementVersion', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'node-declarations-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const report = { metadata: { ...metadata, selection: ['single'] }, apis: {}, tests: [] }
  const sources = { apis: { 'global.Item': typed }, modules: { 'node:sample': module } }
  const file = join(directory, 'global-members.json')
  const supplement = { metadata: { ...metadata, targetVersion: 'other' }, rows: [{ id: 'global.Item', ...shape }] }
  await writeFile(file, JSON.stringify(supplement))
  const data = await writeDeclarations(directory, report, sources)
  assert.equal(data.inputs.globals.status, 'incompatible')
  assert.equal(data.inputs.returned.status, 'missing')
  assert.equal(data.rows[0].outcome, 'pending')
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'declarations.json'), 'utf8')), data)
  const csv = await readFile(join(directory, 'declarations.csv'), 'utf8')
  assert.equal(csv.trim().split('\r\n').length, 3)
  assert.ok(csv.includes(JSON.stringify(typed).replaceAll('"', '""')))
  assert.match(await readFile(join(directory, 'declarations.md'), 'utf8'), /筛选后的用例/)
  await writeFile(file, JSON.stringify({ metadata, rows: [{ id: 'global.Item', ...shape }, { id: 'global.Other', ...shape }] }))
  const current = await writeDeclarations(directory, report, sources)
  assert.deepEqual(current.inputs.globals.scope, { total: 2, sourceOnly: 1, sameName: 0, crossPath: 0, unmapped: 1 })
  await writeFile(file, '{')
  await assert.rejects(writeDeclarations(directory, report, sources), SyntaxError)
})
