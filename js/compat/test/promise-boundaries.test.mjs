import assert from 'node:assert/strict'
import test from 'node:test'
import { promiseBoundaryCases } from '../promise-boundaries.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite, validateCases } from '../protocol.mjs'

const cases = promiseBoundaryCases()
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

// 生命周期用例仅在原生支持时验证回调；其余三项只能作为拒绝分支，不计入成功操作。
test('promiseAndRejectionBoundaries', async () => {
  validateCases(cases)
  const rows = await executeSuite(new NodeReferenceAdapter(), cases)
  assert.deepEqual(cases.flatMap(item => item.apis), [
    'node:v8.promiseHooks', 'node:process.dlopen', 'node:process.execve', 'node:crypto.setEngine',
  ])
  for (const [i, row] of rows.entries()) {
    assert.equal(cases[i].category, 'boundary')
    assert.equal(cases[i].verifiedApis, undefined)
    assert.ok(cases[i].platformReason)
    assert.equal(row.status, 'pass', row.error?.message)
    assert.equal(row.stdout, '')
    assert.equal(row.stderr, '')
  }
  const values = rows.map(row => JSON.parse(row.value))
  assert.deepEqual(values[0], { available: true, check: 'promiseLifecycle' })
  assert.deepEqual(values.slice(1).map(item => item.code), [
    'ERR_DLOPEN_DISABLED', 'ERR_WORKER_UNSUPPORTED_OPERATION', 'ERR_INVALID_ARG_TYPE',
  ])
})

// 缺失实现不调用 getter、不替换构造器，也不增加 Promise 处理器。
test('unavailablePromiseHooksAreNotEmulated', async () => {
  const execute = new AsyncFunction('require', cases[0].source)
  const ctor = Promise
  const then = Promise.prototype.then
  const expected = { available: false, check: 'promiseLifecycle' }
  assert.deepEqual(await execute(() => ({})), expected)
  assert.deepEqual(await execute(() => ({ get promiseHooks() { assert.fail('unexpected read') } })), expected)
  assert.equal(Promise, ctor)
  assert.equal(Promise.prototype.then, then)
})

// 用替身截取 Worker 源码，确认主线程或未禁用扩展时在调用前中止。不会给替身任何原生进程方法。
test('processBoundaryRejectsUnsafeContext', async () => {
  for (const item of cases.filter(entry => entry.modules[0] === 'node:process')) {
    let source
    class Worker {
      constructor(code, options) {
        source = code
        assert.ok(options.execArgv.includes('--no-addons'))
        throw Error('intercepted')
      }
    }
    const execute = new AsyncFunction('require', item.source)
    await assert.rejects(execute(name => name === 'node:worker_threads' ? { Worker } : assert), /intercepted/)
    const probe = new Function('require', 'process', source)
    const processStub = { platform: 'darwin', execArgv: [] }
    assert.throws(() => probe(() => ({ isMainThread: true, parentPort: {} }), processStub), /Expected a Worker/)
    assert.throws(() => probe(() => ({ isMainThread: false, parentPort: {} }), processStub), /Expected --no-addons/)
  }
})
