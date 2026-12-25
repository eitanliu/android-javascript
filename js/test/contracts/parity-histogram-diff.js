const assert = require('node:assert/strict')
const { createHistogram, importHistogram } = require('node:perf_hooks')

// 快照差量包含超界计数，不改变当前直方图或前一个快照，重置后不能跨代比较。
const source = createHistogram({ highest: 1000 })
source.record(1)
source.record(2000)
const previous = source.snapshot()
source.record(42)
source.record(3000)
const delta = source.diff(previous)
assert.equal(delta.constructor.name, 'Histogram')
assert.equal(delta.record, undefined)
assert.deepEqual([delta.count, delta.min, delta.max, delta.exceeds], [1, 42, 42, 1])
assert.deepEqual([previous.count, previous.exceeds, source.count, source.exceeds], [1, 1, 2, 2])
assert.throws(() => previous.diff(source), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => source.diff(createHistogram()), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => source.diff.call({}, source), { code: 'ERR_INVALID_THIS' })
source.subtract(createHistogram({ highest: 1000 }))
assert.equal(source.resetCount, 1)
assert.throws(() => source.diff(previous), { code: 'ERR_INVALID_STATE' })
assert.equal(source.diff(source.snapshot()).resetCount, 0)
const coarse = createHistogram({ lowest: 4 })
const emptyDelta = coarse.diff(coarse.snapshot())
assert.equal(emptyDelta.percentile(50), 3)
assert.equal(emptyDelta.percentiles.get(100), 0)

// 稀疏 CBOR 仅声明布局和桶，缺少的总计、最小值、最大值应从桶恢复。重复键和重复桶都要拒绝。
const minimal = importHistogram(Buffer.from('a402186403010918400a8405020301', 'hex'))
assert.deepEqual([minimal.count, minimal.min, minimal.max], [3, 5, 8])
assert.equal(minimal.countAt(5), 2)
assert.equal(minimal.countAt(8), 1)
for (const value of [
  'a402186403010918400a8405010001',
  'a402186403010918400301',
  'a402186403010918400401',
  'a402186403010918400a82051b8000000000000000',
]) {
  assert.throws(() => importHistogram(Buffer.from(value, 'hex')), { code: 'ERR_INVALID_ARG_VALUE' })
}
'ok'
