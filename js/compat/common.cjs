// 每份上游脚本独占一个进程或会话。只提供已核对的测试辅助接口，业务模块继续由目标加载。
module.exports = function officialHarness(load, file, usesThreadPool, observesResources) {
  'use strict'
  const assert = load('node:assert')
  // 有些官方用例会删除全局定时器来检查内置模块的独立性。
  const nextTurn = setImmediate
  const delay = setTimeout
  const checks = []
  const knownGlobals = new Set()
  let hasInspector = Boolean(process.features.inspector)
  const cases = []
  const pending = new Set()
  const originalExit = new Set(process.listeners('exit'))
  const failures = []
  const domainErrors = []
  function fail(error) {
    failures.push(error)
  }
  // 保留上游针对订阅失败安装的异常处理器。其余异步异常必须使该文件失败。
  function monitor(error) {
    if (process.listenerCount('uncaughtException')) return
    // 监视器先于 domain 的 error 事件触发。只有实际进入同一 domain 的登记回调才能确认已处理。
    const owner = process.domain
    if (owner?.listenerCount('error') && process.hasUncaughtExceptionCaptureCallback()) {
      domainErrors.push({ owner, error })
    } else fail(error)
  }
  function observe(value) {
    if (!(value instanceof Promise)) return
    const settled = value.catch(fail).finally(() => pending.delete(settled))
    pending.add(settled)
  }
  process.on('uncaughtExceptionMonitor', monitor)
  process.on('unhandledRejection', fail)
  function checked(fn, count = 1, minimum = false) {
    if (typeof fn === 'number') {
      count = fn
      fn = undefined
    }
    if (fn === undefined) fn = () => {}
    if (typeof count !== 'number') throw new TypeError('Invalid count: ' + count)
    const record = { name: fn.name, count, minimum, calls: 0 }
    checks.push(record)
    const call = function (...args) {
      record.calls++
      if (record.calls === count) record.complete?.()
      const index = domainErrors.findIndex(item => item.owner === this && Object.is(item.error, args[0]))
      if (index >= 0) domainErrors.splice(index, 1)
      try {
        return Reflect.apply(fn, this, args)
      } catch (error) {
        // 端口的事件分发器可能已捕获异常，不能仅凭 mustCall 的进入次数判定回调断言通过。
        if (index >= 0 || (this === process && error?.code === 'ERR_ASSERTION') ||
            (typeof MessagePort === 'function' && this instanceof MessagePort)) fail(error)
        throw error
      }
    }
    Object.defineProperties(call, {
      name: { value: fn.name, configurable: true },
      length: { value: fn.length, configurable: true },
    })
    return call
  }
  const common = {
    isWindows: process.platform === 'win32',
    hasIntl: typeof Intl === 'object' && typeof Intl.DateTimeFormat === 'function',
    get hasCrypto() {
      if (process.env.NODE_SKIP_CRYPTO) return false
      if (process.platform === 'android') return typeof globalThis.crypto?.getRandomValues === 'function'
      return Boolean(process.versions.openssl)
    },
    platformTimeout(ms) {
      // 两端按 Node 的调试构建与处理器倍率换算，不在隔离会话内读取宿主 /proc。
      const factor = (process.features.debug ? 2 : 1) * (process.arch === 'riscv64' ? 4 : 1)
      return ms * (typeof ms === 'bigint' ? BigInt(factor) : factor)
    },
    get enoughTestMem() {
      return load('node:os').totalmem() > 0x70000000
    },
    skip,
    mustCall: checked,
    mustCallAtLeast: (fn, count) => checked(fn, count, true),
    mustNotCall(message) {
      return function mustNotCall() {
        assert.fail(message || 'Unexpected callback')
      }
    },
    mustSucceed(fn, count) {
      return checked(function (error, ...args) {
        assert.ifError(error)
        if (fn) return Reflect.apply(fn, this, args)
      }, count)
    },
    expectsError(expected, count) {
      return checked((...args) => {
        assert.strictEqual(args.length, 1)
        assert.strictEqual(Object.prototype.propertyIsEnumerable.call(args[0], 'message'), false)
        assert.throws(() => { throw args[0] }, expected)
        return true
      }, count)
    },
  }
  // 用相同版本 test/common 中与平台无关的纯函数生成验证值。
  const { inspect } = load('node:util')
  const mustCall = checked
  let catchWarning
  const fixtures = new Map()
  const fixtureData = new Map()
  function skip(message) {
    throw Object.assign(new Error(message), { code: 'ERR_TEST_SKIP' })
  }
  function register(name, options, fn) {
    if (typeof name === 'function') return { fn: name }
    if (typeof options === 'function') return { name, fn: options }
    if (!fn) throw Error('Missing test body: ' + name)
    return { name, options, fn }
  }
  function test(...args) {
    cases.push(register(...args))
  }
  function describe(...args) {
    const item = register(...args)
    if (item.options?.skip) cases.push(item)
    else if (item.fn()?.then) throw Error('Unsupported asynchronous describe')
  }
  Object.assign(test, { test, it: test, describe, suite: describe })

  const filename = (common.isWindows ? 'C:/' : '/') + file
  const absolute = common.isWindows ? filename.replaceAll('/', '\\') : filename
  function requireModule(id) {
    if (id === '../common') return common
    if (fixtures.has(id)) return fixtures.get(id)
    if (id === '../common/fixtures') {
      const path = load('node:path')
      const resolve = (...parts) => path.resolve(path.dirname(absolute), '../fixtures', ...parts)
      return {
        path: resolve,
        readSync(name, encoding) {
          const file = resolve(...Array.isArray(name) ? name : [name])
          if (!fixtureData.has(file)) throw Error('Unknown fixture: ' + file)
          const data = Buffer.from(fixtureData.get(file))
          return encoding ? data.toString(encoding) : data
        },
      }
    }
    if (id === '../common/wpt') {
      return { harness: {
        test: (fn, name) => test(name, fn),
        assert_equals: assert.strictEqual,
        assert_array_equals: assert.deepStrictEqual,
      } }
    }
    if (id === 'node:test') return test
    return load(id)
  }
  // Android 不公开 V8 调试端口。仅为已审阅的本地 Session 用例验证实际命令往返，不修改进程特性。
  async function supportsLocalInspector() {
    if (!load('node:module').isBuiltin('node:inspector')) return false
    const { Session } = load('node:inspector')
    const session = new Session()
    try {
      session.connect()
      const response = await new Promise((resolve, reject) => {
        session.post('Runtime.evaluate', { expression: '1 + 1' }, (error, value) => {
          if (error) reject(error)
          else resolve(value)
        })
      })
      assert.strictEqual(response.exceptionDetails, undefined)
      assert.strictEqual(response.result.type, 'number')
      assert.strictEqual(response.result.value, 2)
      return true
    } finally {
      session.disconnect()
    }
  }
  /* official helpers */
  return async function execute(run) {
    try {
      if (process.platform === 'android' && (file === 'test/parallel/test-inspector-module.js' ||
          file === 'test/parallel/test-inspector-open-port-integer-overflow.js')) {
        hasInspector = await supportsLocalInspector()
      }
      // 只对显式使用上游 allowGlobals 的用例记录基线，避免枚举时触发全局惰性 getter。
      const originalKeys = common.allowGlobals && new Set(Object.keys(globalThis))
      await run(requireModule, absolute, absolute.slice(0, -file.split('/').at(-1).length - 1), observe)
      let passed = 0
      let skipped = 0
      for (const item of cases) {
        if (item.options?.skip) {
          skipped++
          continue
        }
        await item.fn({ assert })
        passed++
      }
      // 资源计数用例必须先完成自身登记的回调。这里的 Promise 不创建可被断言观察到的定时器。
      if (observesResources && !failures.length) {
        const outstanding = checks.filter(record => record.calls < record.count)
        await Promise.all(outstanding.map(record => new Promise(resolve => { record.complete = resolve })))
      }
      // 原生压缩回调由线程池投递，活动定时器清单无法反映在途请求。独立进程自然空闲后再检查次数。
      if (usesThreadPool && process.platform !== 'android' && !failures.length) {
        await new Promise(resolve => process.once('beforeExit', resolve))
      }
      // 等待已引用的定时器和后继微任务退出。不使用固定睡眠时间替代上游回调计数。
      let idle = 0
      while (idle < 2 && !failures.length) {
        if (pending.size) await Promise.all([...pending])
        await new Promise(resolve => nextTurn(resolve))
        // 系统引擎按需异步装入压缩模块，不会触发进程退出。等待原用例要求的回调，缺失时由用例超时报错。
        const loadingCodec = usesThreadPool && process.platform === 'android' &&
          checks.some(({ calls, count }) => calls < count)
        const busy = pending.size || loadingCodec ||
          process.getActiveResourcesInfo().some(name => name === 'Timeout' || name === 'Immediate')
        if (busy) {
          idle = 0
          await new Promise(resolve => delay(resolve, 5))
        } else idle++
      }
      for (const callback of process.listeners('exit')) {
        if (originalExit.has(callback)) continue
        process.removeListener('exit', callback)
        await callback.call(process, 0)
      }
      if (failures.length) throw failures[0]
      if (domainErrors.length) throw domainErrors[0].error
      if (originalKeys) {
        const leaked = Object.keys(globalThis).filter(key => !originalKeys.has(key) && !knownGlobals.has(globalThis[key]))
        if (leaked.length) assert.fail('Unexpected global(s) found: ' + leaked.join(', '))
      }
      for (const { name, count, calls, minimum } of checks) {
        if (minimum ? calls < count : calls !== count) {
          throw Error('Expected ' + (minimum ? 'at least ' : '') + count + ' calls to ' + (name || 'callback') + ', got ' + calls)
        }
      }
      if (cases.length && !passed) skip('All subtests skipped by upstream conditions')
      return cases.length ? JSON.stringify({ passed, skipped }) : 'ok'
    } finally {
      process.removeListener('uncaughtExceptionMonitor', monitor)
      process.removeListener('unhandledRejection', fail)
    }
  }
}
