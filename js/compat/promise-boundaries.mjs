// 只在引擎公开原生钩子时观察。不给待测 Promise 额外添加 then，不替换全局构造器。
async function observePromiseHooks(require) {
  const descriptor = Object.getOwnPropertyDescriptor(require('node:v8'), 'promiseHooks')
  const hooks = descriptor?.value
  if (!hooks) return { available: false, check: 'promiseLifecycle' }
  const assert = require('node:assert/strict')
  const original = Promise
  const then = Promise.prototype.then

  async function trace(grouped) {
    const entries = []
    const listeners = {
      init(promise, parent) { entries.push(['init', promise, parent]) },
      before(promise) { entries.push(['before', promise]) },
      after(promise) { entries.push(['after', promise]) },
      settled(promise) { entries.push(['settled', promise]) },
    }
    const stops = []
    let root
    let next
    let pending
    let called = 0
    try {
      if (grouped) {
        stops.push(hooks.createHook(listeners))
      } else {
        stops.push(hooks.onInit(listeners.init))
        stops.push(hooks.onBefore(listeners.before))
        stops.push(hooks.onAfter(listeners.after))
        stops.push(hooks.onSettled(listeners.settled))
      }
      assert.equal(Promise, original)
      assert.equal(Promise.prototype.then, then)
      root = new Promise(resolve => resolve(41))
      next = root.then(value => value + 1)
      // resolve 接受 thenable 后还须等待实际完成。本例没有完成，不能出现 settled。
      pending = new Promise(resolve => resolve({ then() { called++ } }))
      assert.equal(await next, 42)
    } finally {
      for (const stop of stops) stop()
    }
    const count = entries.length
    await Promise.resolve()
    assert.equal(entries.length, count)
    assert.equal(called, 1)
    const actions = value => entries.filter(entry => entry[1] === value).map(entry => entry[0])
    assert.deepEqual(actions(root), ['init', 'settled'])
    assert.deepEqual(actions(next), ['init', 'before', 'settled', 'after'])
    assert.deepEqual(actions(pending), ['init', 'before', 'after'])
    assert.equal(entries.find(([event, promise]) => event === 'init' && promise === next)[2], root)
  }
  await trace(false)
  await trace(true)
  return { available: true, check: 'promiseLifecycle' }
}

// 两项调用均限制在 Worker 内。原生必须明确禁用扩展，系统会话自身不提供装载能力。
function workerProbe(operation) {
  const { isMainThread, parentPort } = require('node:worker_threads')
  if (isMainThread || !parentPort) throw Error('Expected a Worker')
  if (process.platform !== 'android' && !process.execArgv.includes('--no-addons')) throw Error('Expected --no-addons')
  process.on('warning', () => {})
  try {
    if (operation === 'dlopen') process.dlopen()
    else if (operation === 'execve') process.execve(null, null, null)
    else throw Error('Unknown operation')
  } catch (error) {
    parentPort.postMessage({ name: error.name, code: error.code })
    return
  }
  throw Error('Expected operation to be rejected')
}

async function observeRejection(require, operation, source) {
  const assert = require('node:assert/strict')
  if (operation === 'setEngine') {
    // 非字符串 id 在进入底层引擎查找前即被拒绝，不给出任何引擎名称。
    const crypto = require('node:crypto')
    assert.throws(() => crypto.setEngine(42), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' })
    return { available: true, check: 'invalidEngineId', code: 'ERR_INVALID_ARG_TYPE' }
  }
  const { Worker } = require('node:worker_threads')
  const { once } = require('node:events')
  const worker = new Worker(source, { eval: true, execArgv: ['--no-addons', '--no-warnings'] })
  let rejection
  worker.on('message', value => { rejection = value })
  const [exitCode] = await once(worker, 'exit')
  assert.equal(exitCode, 0)
  assert.deepEqual(rejection, operation === 'dlopen'
    ? { name: 'Error', code: 'ERR_DLOPEN_DISABLED' }
    : { name: 'TypeError', code: 'ERR_WORKER_UNSUPPORTED_OPERATION' })
  return { available: true, check: 'disabledWorker', code: rejection.code }
}

// 这里的 PASS 只核实拒绝分支，不能登记为已支持加载、替换进程或更换引擎。
export function promiseBoundaryCases() {
  return [
    ['v8', 'promiseHooks', '系统引擎未公开 Promise 生命周期钩子。代理无法可靠观察 thenable 的实际完成时刻，附加 then 会改变未处理拒绝的归属。'],
    ['process', 'dlopen', '仅比较禁用扩展的拒绝结果，不传入模块或库路径。'],
    ['process', 'execve', '仅比较 Worker 拒绝替换进程的错误码，不传入可执行路径或有效参数。'],
    ['crypto', 'setEngine', '仅比较无效 id 的参数校验，不查找或切换引擎。'],
  ].map(([moduleName, member, platformReason]) => {
    const path = moduleName + '.' + member
    const worker = moduleName === 'process' ? '(' + workerProbe.toString() + ')(' + JSON.stringify(member) + ')' : null
    return {
      id: 'boundary/' + path,
      filename: 'boundary/' + path + '.cjs',
      category: 'boundary',
      modules: ['node:' + moduleName],
      apis: ['node:' + path],
      platformReason,
      source: moduleName === 'v8'
        ? 'return await (' + observePromiseHooks.toString() + ')(require)'
        : 'return await (' + observeRejection.toString() + ')(require, ...' + JSON.stringify([member, worker]) + ')',
    }
  })
}
