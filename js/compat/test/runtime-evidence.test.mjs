import assert from 'node:assert/strict'
import test from 'node:test'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite, validateCases } from '../protocol.mjs'
import { mergeReflection, reflectionCases } from '../reflect.mjs'
import { runtimeCases, runtimeEvidence } from '../runtime-evidence.mjs'

// 普通契约和集成样本使用不同的文件与 ID。两个同名注册测试分别检查失败和真正的内存文件加载。
test('runtimeEvidenceSeparatesLoaderCases', async () => {
  const cases = await runtimeCases()
  validateCases(cases)
  assert.equal(cases.length, Object.keys(runtimeEvidence).length)
  assert.equal(cases.find(item => item.id === 'integration/parity-inspector-worker').mode, 'worker-inspector')
  assert.equal(new Set(cases.map(item => item.filename)).size, cases.length)
  for (const item of cases) {
    assert.equal(item.category, item.filename.startsWith('host-contracts/') ? 'integration' : 'behavior')
    assert.deepEqual(item.verifiedApis, Object.keys(item.verificationTypes))
    assert.deepEqual(item.apis, item.verifiedApis)
    assert.deepEqual(item.modules, [...new Set(item.apis.map(id => id.split('.')[0]))])
  }
  const invalid = cases.find(item => item.id === 'behavior/parity-memory-module-register')
  const files = cases.find(item => item.id === 'integration/parity-memory-module-register-files')
  assert.equal(invalid.mode, 'memory')
  assert.equal(files.mode, 'memory')
  assert.equal(invalid.verificationTypes['node:module.register'], 'error')
  assert.equal(files.verificationTypes['node:module.register'], 'call')
  assert.match(invalid.source, /ERR_UNSUPPORTED_RESOLVE_REQUEST/)
  assert.match(files.source, /alias:number\.mjs/)
  assert.ok(cases.some(item => item.modules.includes('node:vm') && item.category === 'integration'))
})

// 只核对显式用到的继承方法和别名，不用会话构造成功推断其他接口的结果。
test('runtimeEvidenceLimitsInheritedAndConditionalPaths', () => {
  const inspector = runtimeEvidence['parity-inspector-session']
  for (const module of ['node:inspector', 'node:inspector/promises']) {
    const methods = Object.keys(inspector).filter(key => key.startsWith(module + '.Session.prototype.'))
    assert.deepEqual(methods.map(id => id.split('.').at(-1)).sort(), ['connect', 'disconnect', 'on', 'post'])
    assert.equal(inspector[module + '.NetworkResources'], 'value')
    assert.equal(inspector[module + '.open'], undefined)
  }
  assert.equal(inspector['node:inspector.Session.prototype.on'], 'event')
  assert.equal(inspector['node:inspector/promises.Session.prototype.on'], 'call')
  assert.equal(runtimeEvidence['parity-v8-runtime']['node:v8.startupSnapshot'], 'value')
  assert.equal(runtimeEvidence['parity-module-register']['node:module.Module.register'], 'call')
  assert.equal(runtimeEvidence['parity-http2-session']['node:http2.createSecureServer'], 'call')
  const events = runtimeEvidence['parity-inspector-events']
  assert.equal(events['node:inspector.Session.prototype.connectToMainThread'], 'error')
  assert.equal(events['node:inspector/promises.Session.prototype.on'], 'event')
  for (const item of Object.values(runtimeEvidence)) {
    assert.equal(item['node:inspector.open'], undefined)
    assert.equal(item['node:inspector/promises.open'], undefined)
    assert.equal(item['node:vm.Script.prototype.createCachedData'], undefined)
  }
})

// 使用锁定版本的真实内置模块验证路径，并逐个在原生独立进程执行完整契约。
test('runtimeEvidenceMatchesNodeReference', async () => {
  const cases = await runtimeCases()
  const ids = new Set(Object.values(runtimeEvidence).flatMap(item => Object.keys(item)))
  const modules = [...new Set([...ids].map(id => id.split('.')[0]))]
  const probes = reflectionCases(modules)
  const results = await executeSuite(new NodeReferenceAdapter(), [...probes, ...cases])
  const reference = mergeReflection(results)
  assert.deepEqual(reference.errors, [])
  for (const id of ids) assert.ok(Object.hasOwn(reference.apis, id), id)
  for (const result of results.slice(probes.length)) {
    assert.equal(result.status, 'pass', result.id + ' ' + result.error?.message)
    assert.equal(result.value, 'ok', result.id)
    assert.equal(result.stdout, '', result.id)
    assert.equal(result.stderr, '', result.id)
  }
})
