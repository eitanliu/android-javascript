const assert = require('node:assert/strict')
const {
  Performance, PerformanceObserver, PerformanceObserverEntryList, PerformanceMark,
  PerformanceResourceTiming, timerify, performance: perf,
} = require('node:perf_hooks')

// 构造调用保持目标类型，观察记录保留参数引用，普通同步异常不产生记录。
for (const Type of [Performance, PerformanceObserverEntryList, PerformanceResourceTiming]) {
  assert.throws(() => new Type(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
}
assert.equal(perf.timerify, timerify)
class Request {
  constructor(url, options) {
    this.url = url
    this.options = options
  }
}
const TimedRequest = timerify(Request)
assert.equal(TimedRequest.name, 'timerified Request')
assert.equal(TimedRequest.length, 2)
assert.deepEqual(Object.keys(TimedRequest), ['length', 'name'])
const observer = new PerformanceObserver(() => {})
assert.throws(() => observer.observe(), { code: 'ERR_MISSING_ARGS' })
observer.observe({ type: 'function' })
const options = { method: 'GET' }
assert.ok(new TimedRequest('/index', options) instanceof Request)
assert.throws(timerify(() => { throw new Error('sync') }), /sync/)
const records = observer.takeRecords()
assert.equal(records.length, 1)
assert.equal(records[0].name, 'Request')
assert.equal(records[0][1], options)
assert.equal(records[0].detail[1], options)
assert.throws(() => observer.observe({ entryTypes: ['function'] }), { name: 'InvalidModificationError' })
observer.disconnect()

// 异步异常仍然要在 Promise 结算后生成一条记录。
let deliver
const received = new Promise(resolve => { deliver = resolve })
const asyncObserver = new PerformanceObserver(list => deliver(list.getEntriesByType('function')))
asyncObserver.observe({ type: 'function' })
const reject = timerify(async function request() {
  throw new Error('failure')
})
await assert.rejects(reject(), /failure/)
assert.deepEqual((await received).map(entry => entry.name), ['request'])
asyncObserver.disconnect()

// 直接构造的标记参与按名计时，但不写入公开列表。
new PerformanceMark('unlisted', { startTime: 7 })
assert.equal(perf.getEntriesByName('unlisted').length, 0)
const measured = perf.measure('duration', { start: 'unlisted', duration: 5, detail: options })
assert.equal(measured.startTime, 7)
assert.equal(measured.duration, 5)
assert.notEqual(measured.detail, options)
perf.clearMarks('unlisted')
perf.clearMeasures('duration')
assert.throws(() => perf.measure('missing', 'unlisted'), { name: 'SyntaxError' })
assert.throws(() => perf.mark('negative', { startTime: -1 }), { code: 'ERR_PERFORMANCE_INVALID_TIMESTAMP' })

// 缓冲区溢出时，监听器可以清空旧条目，再按到达顺序补入新记录。
perf.setResourceTimingBufferSize(1)
const full = new Promise(resolve => {
  perf.addEventListener('resourcetimingbufferfull', () => {
    perf.clearResourceTimings()
    resolve()
  }, { once: true })
})
for (const startTime of [1, 2, 3]) {
  const timing = {
    startTime, endTime: 15, encodedBodySize: 7,
    firstInterimNetworkResponseStartTime: 5, finalNetworkResponseStartTime: 9,
  }
  const resource = perf.markResourceTiming(timing, 'https://example.org/', 'fetch', globalThis, '', {}, 200)
  assert.equal(resource.responseStart, 5)
  assert.equal(resource.finalResponseHeadersStart, 9)
  assert.equal(resource.transferSize, 307)
}
await full
assert.deepEqual(perf.getEntriesByType('resource').map(entry => entry.startTime), [2])
perf.clearResourceTimings()
perf.setResourceTimingBufferSize(250)
'ok'
