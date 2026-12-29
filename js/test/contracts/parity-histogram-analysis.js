const assert = require('node:assert/strict')
const { createHistogram, importHistogram, monitorEventLoopDelay } = require('node:perf_hooks')
const { setTimeout: wait } = require('node:timers/promises')
function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-10, actual + ' != ' + expected)
}

// 两组样本含相同数值。比较快照和导入结果，保留并列秩校正和 Node 的自比较语义。
const left = createHistogram()
const right = createHistogram()
for (const n of [1, 2, 3, 4, 6]) left.record(n)
for (const n of [3, 4, 4, 5, 8]) right.record(n)
const a = left.snapshot()
const b = importHistogram(right.export())
assert.equal(a.ksTest(b), 0.4)
assert.equal(a.cliffsD(b), -0.48)
close(a.cohensD(b), -0.8318003918560579)
assert.equal(a.cohensD(b), -b.cohensD(a))
const mw = a.mannWhitneyTest(b)
assert.equal(Object.getPrototypeOf(mw), null)
assert.equal(mw.uStatistic, 6.5)
close(mw.zScore, -1.2727922061357855)
close(mw.pValue, 0.20309178757716784)
assert.equal(a.mannWhitneyTest(a).uStatistic, 0)
assert.equal(a.mannWhitneyTest(a.snapshot()).uStatistic, 12.5)
const comparison = a.welchTest(b)
assert.equal(Object.getPrototypeOf(comparison.confidenceInterval), null)
assert.equal(comparison.degreesOfFreedom, 8)
close(comparison.tStatistic, -1.315191898442858)
close(comparison.pValue, 0.22488916313113794)
close(comparison.confidenceInterval.lower, -4.4053751096662666)
close(comparison.confidenceInterval.upper, 1.2053751096662673)
assert.equal(a.welchTest(a).degreesOfFreedom, 0)
const interval = a.meanCI({ confidence: 0.8 })
assert.equal(interval.mean, 3.2)
close(interval.lower, 1.8810860929076911)
close(interval.upper, 4.518913907092309)
assert.deepEqual(a.percentileCI(60, { confidence: 0.8 }), { __proto__: null, lower: 2, value: 3, upper: 6 })
const empty = createHistogram()
assert.ok(Number.isNaN(empty.meanCI().mean))
assert.equal(empty.ksTest(a), 0)
assert.equal(a.welchTest(empty).pValue, 1)
assert.equal(a.cliffsD(empty), 0)
empty.record(7)
assert.ok(Number.isNaN(empty.meanCI().lower))
empty.record(7)
assert.equal(empty.meanCI().upper, 7)
assert.throws(() => a.meanCI({ confidence: 1 }), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => a.percentileCI(0), { code: 'ERR_OUT_OF_RANGE' })
for (const name of ['ksTest', 'cohensD', 'cliffsD', 'mannWhitneyTest', 'welchTest']) {
  assert.throws(() => a[name](null), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => a[name].call({}, b), { code: 'ERR_INVALID_THIS' })
}

// 调用时复制分位边界并保留样本快照。缓存只复用原始桶，不能被调用方修改或跨重置沿用。
const points = [0, 0.25, 0.5, 0.75, 1]
const pending = a.qrde({ probabilities: points, dequantize: 'none', cache: true })
assert.ok(pending instanceof Promise)
points[1] = 0.8
a.reset()
const result = await pending
assert.equal(Object.getPrototypeOf(result), null)
assert.equal(result.count, 5n)
assert.equal(result.bucketCount, 5)
assert.equal(result.corrections, 0)
assert.equal(result.probabilities[1], 0.25)
assert.ok(result.quantiles instanceof Float64Array && result.densities instanceof Float64Array)
const expected = [1, 1.7716169676864817, 3.05792, 4.680771092811372, 6]
expected.forEach((value, i) => close(result.quantiles[i], value))
for (let i = 0; i < result.densities.length; i++) {
  close(result.densities[i] * (result.quantiles[i + 1] - result.quantiles[i]), 0.25)
}
assert.equal((await a.qrde({ cache: true })).count, 0n)
assert.deepEqual([...(await empty.qrde({ bins: 2 })).densities], [Infinity, Infinity])
assert.deepEqual([...(await empty.qrde({ bins: 2, dequantize: 'all' })).quantiles], [6.5, 7, 7.5])
assert.throws(() => a.qrde({ bins: 0 }), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => a.qrde({ probabilities: [0, 0.3, 0.2, 1] }), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => a.qrde({ cache: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })

// 采样单位为纳秒。观察已有样本后释放，再等几个周期确认计数停止增长。
const monitor = monitorEventLoopDelay({ resolution: 5 })
assert.equal(monitor.constructor.name, 'ELDHistogram')
assert.equal(monitor.record, undefined)
try {
  assert.equal(monitor.enable(), true)
  assert.equal(monitor.enable(), false)
  while (!monitor.count) await wait(10)
  assert.ok(monitor.min >= 1e6)
  assert.equal(monitor[Symbol.dispose](), undefined)
  const count = monitor.count
  await wait(20)
  assert.equal(monitor.count, count)
  assert.equal(monitor.disable(), false)
  assert.equal(monitor.enable(), true)
} finally {
  monitor[Symbol.dispose]()
}
assert.equal(monitor.disable(), false)

// 克隆保留共享计数和消息内的重复引用，独立快照不会随原始记录器重置。
{
  const { inspect } = require('node:util')
  const original = createHistogram()
  const [copy, alias] = structuredClone([original, original])
  assert.equal(copy, alias)
  copy.record(14)
  assert.equal(original.count, 1)
  const snapshot = copy.snapshot()
  const view = structuredClone(snapshot)
  assert.equal(view.record, undefined)
  assert.equal(inspect(original, { depth: -1 }), '[RecordableHistogram]')
  assert.equal(inspect(view, { depth: -1 }), '[Histogram]')
  assert.equal(inspect(snapshot, { depth: 0 }), 'Histogram [Object]')
  snapshot.reset()
  assert.equal(view.count, 0)
  assert.equal(original.count, 1)
  assert.throws(() => monitorEventLoopDelay({ samplePerIteration: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
  const timing = structuredClone(monitor)
  assert.equal(timing.constructor.name, 'Histogram')
  assert.equal(timing.count, monitor.count)
  assert.equal(timing.enable, undefined)
}

// 窗口方法来自共享原型，提取后按调用时的实际接收者记录与重置。
{
  const { createSlidingWindowHistogram } = require('node:perf_hooks')
  const options = { chunks: 1, recordsPerChunk: 2 }
  const first = createSlidingWindowHistogram(options)
  const second = createSlidingWindowHistogram(options)
  assert.equal(first.constructor.name, 'SlidingWindowHistogram')
  assert.throws(() => new first.constructor(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
  assert.deepEqual(Object.keys(first), [])
  for (const key of ['record', 'snapshot', 'reset']) {
    const method = first[key]
    assert.equal(method, second[key])
    assert.equal(Object.hasOwn(first.constructor.prototype, key), true)
    assert.throws(() => method(), TypeError)
    assert.throws(() => method.call({}), { code: 'ERR_INVALID_THIS' })
  }
  const { record, snapshot, reset } = first
  record.call(second, 1)
  record.call(second, 2)
  const prior = snapshot.call(second)
  record.call(second, 3)
  assert.equal(prior.count, 2)
  assert.equal(second.snapshot().count, 1)
  assert.equal(second.snapshot().min, 3)
  assert.equal(first.snapshot().count, 0)
  reset.call(second)
  assert.equal(second.snapshot().count, 0)
}
'ok'
