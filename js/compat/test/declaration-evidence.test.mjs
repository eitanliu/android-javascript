import assert from 'node:assert/strict'
import test from 'node:test'
import { declarationReport } from '../declarations.mjs'
import { iterFileHandleCases } from '../iter-file-handle.mjs'
import { promiseBoundaryCases } from '../promise-boundaries.mjs'
import { runtimeCases } from '../runtime-evidence.mjs'

const checked = sample => ({ ...sample, status: 'PASS', reference: { status: 'pass' }, target: { status: 'pass' } })
function lookup(id, tests, boundaries = []) {
  const declaration = { kind: 'function', sources: [] }
  const sources = { apis: { [id]: declaration } }
  return declarationReport({ metadata: {}, apis: {}, tests, boundaries }, sources).rows[0]
}

// 三种文件句柄操作分别绑定调用分支，不能从读取描述符、关闭开关或单端通过推断操作成功。
test('fileIteratorDeclarationsKeepTheExperimentAndReceiver', () => {
  const cases = iterFileHandleCases()
  for (const sample of cases) {
    const id = name => 'node:fs/promises.FileHandle.prototype.' + name
    const methods = sample.id.includes('-disabled-') ? [] : sample.id.includes('-consumers-')
      ? ['pullSync'] : [sample.id.includes('-sync-') ? 'pullSync' : 'pull', 'writer']
    assert.deepEqual(Object.keys(sample.sourceVerificationTypes ?? {}), methods.map(id))
    assert.equal(sample.verifiedApis, undefined)
    const item = checked(sample)
    for (const path of methods.map(id)) {
      assert.equal(lookup(path, [item]).outcome, 'operation')
      assert.equal(lookup(path, [{ ...item, flags: [] }]).outcome, 'linked')
      assert.equal(lookup(path, [{ ...item, target: { status: 'fail' } }]).outcome, 'linked')
    }
  }
})

// Inspector 的实验开关彼此独立。重复的 DOMStorage 标题只能查到实际命名空间的证据。
test('inspectorDeclarationsRequireTheRightFlag', async () => {
  const cases = (await runtimeCases()).map(checked)
  const protocol = cases.find(sample => sample.id === 'integration/parity-inspector-protocol')
  const resource = cases.find(sample => sample.id === 'integration/parity-inspector-network-resource')
  for (const module of ['node:inspector', 'node:inspector/promises']) {
    const paths = Object.keys(protocol.sourceVerificationTypes).filter(path => path.startsWith(module + '.'))
    assert.equal(paths.length, 14)
    assert.equal(resource.sourceVerificationTypes[module + '.NetworkResources.put'], 'call')
  }
  for (const sample of [protocol, resource]) {
    for (const path of Object.keys(sample.sourceVerificationTypes)) {
      assert.equal(sample.verifiedApis.includes(path), false)
      assert.equal(lookup(path, [sample]).outcome, 'operation')
      const other = sample === protocol ? resource : protocol
      assert.equal(lookup(path, [{ ...sample, flags: other.flags }]).outcome, 'linked')
      if (path.startsWith('node:inspector.DOMStorage.')) {
        const title = lookup(path.replace('.DOMStorage.', '.'), [sample])
        assert.equal(title.outcome, 'pending')
        assert.equal(title.crossPath.id, path)
        assert.equal(title.crossPath.outcome, 'operation')
      }
    }
  }
})

// 仅快照状态读取为正向调用。生命周期观察由边界探针完成，不能算作双端验证。
test('v8DeclarationsKeepSnapshotRejectionsAndHookBoundaries', async () => {
  const snapshot = checked((await runtimeCases()).find(sample => sample.id === 'behavior/parity-v8-runtime'))
  assert.equal(Object.keys(snapshot.sourceVerificationTypes).length, 4)
  for (const path of Object.keys(snapshot.sourceVerificationTypes)) {
    assert.equal(lookup(path, [snapshot]).outcome, path.endsWith('.isBuildingSnapshot') ? 'operation' : 'restricted')
  }
  const hooks = checked(promiseBoundaryCases().find(sample => sample.id === 'boundary/v8.promiseHooks'))
  assert.deepEqual(hooks.apis, ['node:v8.promiseHooks'])
  for (const key of ['createHook', 'onInit', 'onBefore', 'onAfter', 'onSettled']) {
    const id = 'node:v8.promiseHooks.' + key
    const row = lookup(id.replace('.promiseHooks.', '.'), [], [hooks])
    assert.equal(row.outcome, 'pending')
    assert.equal(row.crossPath.id, id)
    assert.equal(row.crossPath.outcome, 'linked')
    assert.equal(row.crossPath.tests[0].verified, false)
  }
})

// spawn 的选项标题与返回的 ChildProcess.stdio 是不同接收者。
test('spawnOptionHeadingsRemainData', () => {
  const fields = ['node:child_process.spawn.detached', 'node:child_process.spawn.stdio']
  const instance = 'node:child_process.ChildProcess.prototype.stdio'
  const item = { kind: 'property', sources: ['doc/api/child_process.md'] }
  const apis = Object.fromEntries([...fields, instance].map(id => [id, item]))
  const data = declarationReport({ metadata: {}, apis: {}, tests: [] }, { apis })
  for (const row of data.rows) {
    if (row.id === instance) assert.equal(row.category, 'instance')
    else {
      assert.equal(row.category, 'argumentDictionary')
      assert.equal(row.role.optional, true)
      assert.equal(row.outcome, 'dataShape')
    }
  }
})
