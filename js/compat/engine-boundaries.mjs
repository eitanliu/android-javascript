// 每条路径单独回报，避免同组中一个缺失导出掩盖其他操作的异常。只返回公开类型和错误码。
const cases = [
  ['v8', 'cachedDataVersionTag', 'versionTag', '系统未公开与编译缓存对应的版本标识'],
  ['v8', 'getHeapStatistics', 'heap', '系统未公开单个实例的堆用量统计'],
  ['v8', 'getHeapSpaceStatistics', 'spaces', '系统未公开 V8 各堆分区的统计'],
  ['v8', 'getHeapCodeStatistics', 'code', '系统未公开当前实例的代码和元数据用量'],
  ['v8', 'getCppHeapStatistics', 'cpp', '系统未公开 V8 管理的 C++ 堆用量'],
  ['v8', 'getHeapSnapshot', 'invalidOptions', '仅验证参数拒绝，不获取或保存堆快照'],
  ['v8', 'writeHeapSnapshot', 'invalidPath', '仅验证非法路径参数，不写入堆快照'],
  ['v8', 'setHeapSnapshotNearHeapLimit', 'invalidLimit', '仅验证零值拒绝，不注册临界回调'],
  ['v8', 'queryObjects', 'invalidConstructor', '仅验证无效构造器，不查询堆内对象'],
  ['v8', 'setFlagsFromString', 'invalidFlags', '两端均在参数校验时拒绝 null。Android 的空串调用不改变配置，非空标志写入诊断，系统未开放引擎标志设置。'],
  ['v8', 'isStringOneByteRepresentation', 'stringType', '底层字符存储格式不能从字符内容推断'],
  ['v8', 'startCpuProfile', 'presence', '仅检查导出，不启动 CPU 采样'],
  ['v8', 'GCProfiler', 'idleProfiler', '仅构造未启动的垃圾回收分析器'],
  ['v8', 'GCProfiler.prototype.start', 'presence', '仅检查方法，不启动垃圾回收采样'],
  ['v8', 'GCProfiler.prototype.stop', 'stopIdle', '仅停止未启动的分析器，不读取回收记录'],
  ['v8', 'GCProfiler.prototype[Symbol.dispose]', 'disposeIdle', '仅释放未启动的分析器'],
  ['vm', 'Script.prototype.createCachedData', 'cacheRoundTrip', '两端均能在当前会话复用同一源码。Android 的 Buffer 标识本会话的解析结果，不能与 Node.js 的 V8 编译缓存交换。'],
  ['vm', 'measureMemory', 'invalidMode', '仅验证不支持的统计模式，不读取上下文内存'],
  ...['getHeapSnapshot', 'getHeapStatistics', 'cpuUsage', 'startCpuProfile', 'startHeapProfile'].map(name => [
    'worker_threads', 'Worker.prototype.' + name, 'exitedWorker', '仅验证已退出 Worker 的拒绝路径，不采集存活实例的数据',
  ]),
]

async function observe(require, moduleName, member, check) {
  const api = require('node:' + moduleName)
  const keys = member.replace('[Symbol.dispose]', '.@dispose').split('.')
  let entry = api
  for (const key of keys) {
    // Script.prototype.createCachedData 由原生脚本基类提供。沿继承链查找，不主动读取访问器。
    let property
    for (let owner = entry; owner && owner !== Object.prototype && owner !== Function.prototype; owner = Object.getPrototypeOf(owner)) {
      property = Object.getOwnPropertyDescriptor(owner, key === '@dispose' ? Symbol.dispose : key)
      if (property) break
    }
    if (!property) return { available: false, check }
    if (!Object.hasOwn(property, 'value')) return { available: true, kind: 'accessor', check: 'presence' }
    entry = property.value
  }
  const assert = require('node:assert/strict')
  assert.equal(typeof entry, 'function')
  const observation = { available: true, check }
  const numeric = value => Number.isFinite(value) && value >= 0
  function invalid(input, code) {
    assert.throws(() => entry(input), { code })
    observation.code = code
  }
  switch (check) {
    case 'presence':
      break
    case 'invalidFlags': {
      // 锁定版本的 validateString 和 Android 默认实现均先检查字符串类型。其他运行时只观察导出。
      const runtime = require('node:process')
      const reference = runtime.version === 'v24.24.0' && runtime.release.name === 'node' && runtime.platform !== 'android'
      const target = runtime.platform === 'android' && runtime.release.name === 'android-javascript' && runtime.version === ''
      if (!reference && !target) return { available: true, check: 'presence' }
      invalid(null, 'ERR_INVALID_ARG_TYPE')
      break
    }
    case 'cacheRoundTrip': {
      const code = '37 + 5'
      const compiled = new api.Script(code)
      const cache = Reflect.apply(entry, compiled, [])
      assert.ok(Buffer.isBuffer(cache) && cache.length > 0)
      const restored = new api.Script(code, { cachedData: cache })
      assert.equal(restored.cachedDataRejected, false)
      assert.equal(restored.runInThisContext(), 42)
      break
    }
    case 'versionTag':
      assert.ok(Number.isInteger(entry()))
      break
    case 'heap': {
      const stats = entry()
      assert.ok(numeric(stats.total_heap_size) && numeric(stats.used_heap_size) && numeric(stats.heap_size_limit))
      break
    }
    case 'spaces': {
      const spaces = entry()
      assert.ok(Array.isArray(spaces) && spaces.length > 0)
      assert.ok(spaces.every(item => typeof item.space_name === 'string' && numeric(item.space_size)))
      break
    }
    case 'code':
      assert.ok(numeric(entry().code_and_metadata_size))
      break
    case 'cpp': {
      const stats = entry('brief')
      assert.ok(stats.detail_level === 'brief' && numeric(stats.used_size_bytes))
      break
    }
    case 'stringType':
      assert.equal(entry('hello world!'), true)
      assert.equal(entry('你好'), false)
      break
    // 锁定版本在进入底层操作前校验参数。只传不满足类型或范围的输入。
    case 'invalidOptions':
    case 'invalidPath':
    case 'invalidConstructor':
      invalid(null, 'ERR_INVALID_ARG_TYPE')
      break
    case 'invalidLimit':
      invalid(0, 'ERR_OUT_OF_RANGE')
      break
    case 'invalidMode':
      invalid({ mode: 'invalid' }, 'ERR_INVALID_ARG_VALUE')
      break
    case 'idleProfiler':
      assert.ok(new entry() instanceof entry)
      break
    case 'stopIdle':
    case 'disposeIdle':
      assert.equal(Reflect.apply(entry, new api.GCProfiler(), []), undefined)
      break
    case 'exitedWorker': {
      const { once } = require('node:events')
      const worker = new api.Worker('', { eval: true })
      const [exitCode] = await once(worker, 'exit')
      assert.equal(exitCode, 0)
      assert.equal(worker.threadId, -1)
      // 校验先于存活检查。全部操作均在 exit 已交付之后进行，不访问运行中的堆或启动采样。
      if (member === 'Worker.prototype.cpuUsage') {
        assert.throws(() => entry.call(worker, { user: 0 }), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' })
        assert.throws(() => entry.call(worker, { user: -1, system: 0 }), { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' })
      }
      if (member === 'Worker.prototype.getHeapSnapshot') {
        for (const options of [null, { exposeInternals: 1 }, { exposeNumericValues: 'yes' }]) {
          assert.throws(() => entry.call(worker, options), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' })
        }
      }
      const order = []
      queueMicrotask(() => order.push('before'))
      const task = entry.call(worker)
      assert.ok(task instanceof Promise)
      order.push('return')
      const checked = task.then(() => assert.fail('Unexpected result after Worker exit'), error => {
        order.push('reject')
        assert.equal(error.name, 'Error')
        assert.equal(error.code, 'ERR_WORKER_NOT_RUNNING')
        assert.equal(error.message, 'Worker instance not running')
        return error.code
      })
      queueMicrotask(() => order.push('after'))
      observation.code = await checked
      assert.deepEqual(order, ['return', 'before', 'reject', 'after'])
      break
    }
    default:
      throw Error('Unknown engine check')
  }
  return observation
}

// 这些用例记录能力差异，不登记 verifiedApis，不能作为正常调用通过的证据。
export function engineBoundaryCases() {
  return cases.map(([moduleName, member, check, platformReason]) => {
    const name = moduleName + '.' + member
    return {
      id: 'boundary/' + name,
      filename: 'boundary/' + name + '.cjs',
      category: 'boundary',
      modules: ['node:' + moduleName],
      apis: ['node:' + name],
      platformReason,
      source: 'return await (' + observe.toString() + ')(require, ...' + JSON.stringify([moduleName, member, check]) + ')',
    }
  })
}
