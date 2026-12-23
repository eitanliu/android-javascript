const assert = require('node:assert/strict')
const perf = require('node:perf_hooks')
const { performance } = perf
for (const Type of [perf.PerformanceEntry, perf.PerformanceMeasure, perf.PerformanceResourceTiming]) {
  assert.throws(() => new Type(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
}
assert.equal(performance.nodeTiming.entryType, 'node')
assert.equal(performance.nodeTiming.startTime, 0)
assert.ok(performance.nodeTiming.duration >= 0)
assert.ok(performance.nodeTiming.bootstrapComplete >= performance.nodeTiming.environment)
assert.ok(performance.nodeTiming.idleTime >= 0)
assert.equal(performance.onresourcetimingbufferfull, null)
assert.equal(performance.toJSON().timeOrigin, performance.timeOrigin)
assert.equal(typeof performance.toJSON().eventLoopUtilization.active, 'number')
const detail = { items: ['a'] }
const mark = performance.mark('entry-probe', { startTime: 10, detail })
const measurement = performance.measure('span', { start: 'entry-probe', duration: 7, detail })
detail.items.push('b')
assert.equal(measurement.duration, 7)
assert.equal(measurement.startTime, 10)
assert.deepStrictEqual(mark.detail.items, ['a'])
assert.deepStrictEqual(measurement.detail.items, ['a'])
assert.equal(Object.hasOwn(measurement, 'duration'), false)
assert.equal(typeof Object.getOwnPropertyDescriptor(perf.PerformanceEntry.prototype, 'duration').get, 'function')
assert.throws(() => performance.mark('bad', { startTime: -1 }), { code: 'ERR_PERFORMANCE_INVALID_TIMESTAMP' })
assert.throws(() => performance.mark('nodeStart'), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => performance.measure('bad', { start: 1, end: 4, duration: 9 }), {
  code: 'ERR_PERFORMANCE_MEASURE_INVALID_OPTIONS',
})
performance.clearMarks('entry-probe')
performance.clearMeasures('span')
'ok'
