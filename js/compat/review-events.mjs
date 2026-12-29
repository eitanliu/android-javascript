import { verifyHybridDispatch } from './hybrid-dispatch.mjs'

// 同一组公开操作分别通过模块本身、构造器、异步资源和域实例执行。
async function eventReceivers(require) {
  const assert = require('node:assert/strict')
  const events = require('node:events')
  const hooks = require('node:async_hooks')
  assert.equal(events.usingDomains, false)
  assert.equal(events.once[Symbol.toStringTag], 'AsyncFunction')
  const domain = require('node:domain')
  const { EventEmitter, EventEmitterAsyncResource } = events
  for (const Type of [events, EventEmitter, EventEmitterAsyncResource, domain.Domain]) {
    assert.equal(Type.usingDomains, true)
    assert.equal(Type.defaultMaxListeners, 10)
    assert.equal(Type.captureRejections, false)
    assert.equal(Type.captureRejectionSymbol, Symbol.for('nodejs.rejection'))
    assert.equal(Type.kMaxEventTargetListeners.description, 'events.maxEventTargetListeners')
    assert.equal(Type.kMaxEventTargetListenersWarned.description, 'events.maxEventTargetListenersWarned')
    const basic = new Type.EventEmitter()
    assert.ok(basic instanceof EventEmitter)
    assert.equal(Type.init.call(basic, { captureRejections: true }), undefined)
    const resource = new Type.EventEmitterAsyncResource({ name: 'event-review', triggerAsyncId: 23 })
    try {
      assert.equal(resource.asyncResource.eventEmitter, resource)
      assert.equal(resource.triggerAsyncId, 23)
      let active
      resource.once('resource', () => { active = hooks.executionAsyncId() })
      resource.emit('resource')
      assert.equal(active, resource.asyncId)
    } finally {
      resource.emitDestroy()
    }
    const emitter = new Type({ name: 'event-review' })
    try {
      assert.equal(emitter.setMaxListeners(7), emitter)
      assert.equal(emitter.getMaxListeners(), 7)
      Type.setMaxListeners(9, emitter, basic)
      assert.equal(Type.getMaxListeners(emitter), 9)
      assert.equal(basic.getMaxListeners(), 9)
      const calls = []
      const key = Symbol('sample')
      const first = value => calls.push('a' + value)
      const second = value => calls.push('b' + value)
      assert.equal(emitter.addListener(key, first), emitter)
      assert.equal(emitter.on(key, second), emitter)
      emitter.prependListener(key, first)
      emitter.once(key, second)
      emitter.prependOnceListener(key, first)
      assert.equal(emitter.listenerCount(key, first), 3)
      assert.equal(Type.listenerCount(emitter, key), 5)
      assert.equal(emitter.eventNames().includes(key), true)
      assert.deepEqual(emitter.listeners(key), [first, first, first, second, second])
      assert.deepEqual(Type.getEventListeners(emitter, key), emitter.listeners(key))
      assert.equal(emitter.rawListeners(key)[0].listener, first)
      assert.equal(emitter.emit(key, 1), true)
      assert.deepEqual(calls, ['a1', 'a1', 'a1', 'b1', 'b1'])
      emitter.removeListener(key, first)
      emitter.off(key, second)
      assert.deepEqual(emitter.listeners(key), [first])
      emitter.removeAllListeners(key)
      assert.equal(emitter.emit(key, 2), false)
      assert.throws(() => emitter.on(key, null), { code: 'ERR_INVALID_ARG_TYPE' })
      assert.throws(() => emitter.setMaxListeners(-1), { code: 'ERR_OUT_OF_RANGE' })

      const seen = []
      emitter.once(Type.errorMonitor, e => seen.push(e.message))
      emitter.once('error', () => seen.push('handled'))
      emitter.emit('error', new Error('problem'))
      assert.deepEqual(seen, ['problem', 'handled'])
      const once = Type.once(emitter, 'next')
      const iterator = Type.on(emitter, 'next', { close: ['end'] })
      emitter.emit('next', 1, 2)
      emitter.emit('end')
      assert.deepEqual(await once, [1, 2])
      assert.deepEqual((await iterator.next()).value, [1, 2])
      assert.equal((await iterator.next()).done, true)
      const control = new AbortController()
      const hook = Type.addAbortListener(control.signal, () => seen.push('abort'))
      const pending = Type.once(emitter, 'cancel', { signal: control.signal })
      control.abort('stop')
      await assert.rejects(pending, { code: 'ABORT_ERR', cause: 'stop' })
      hook[Symbol.dispose]()
      assert.equal(seen.at(-1), 'abort')
      assert.equal(emitter.listenerCount('cancel'), 0)
    } finally {
      if (emitter instanceof EventEmitterAsyncResource) emitter.emitDestroy()
    }
  }
  assert.throws(() => new EventEmitterAsyncResource(), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(domain.Domain.prototype.members, undefined)
  const parent = domain.create()
  const child = domain.createDomain()
  const member = new EventEmitter()
  parent.add(member)
  child.add(member)
  assert.deepEqual(parent.members, [])
  assert.deepEqual(child.members, [member])
  child.remove(member)
  assert.equal(member.domain, null)
  parent.enter()
  try {
    assert.equal(domain.active, parent)
    assert.equal(child.run(() => domain.active), child)
    assert.equal(child.bind(value => domain.active === child && value)(42), 42)
    assert.equal(domain.active, parent)
    const errors = []
    child.on('error', error => errors.push(error.message))
    const callback = child.intercept(value => value + 1)
    assert.equal(callback(null, 3), 4)
    callback(new Error('broken'))
    assert.deepEqual(errors, ['broken'])
  } finally {
    parent.exit()
  }
  return 'ok'
}

function paths(prefix, type, names) {
  return Object.fromEntries(names.split(/\s+/).filter(Boolean).map(name => [prefix + '.' + name, type]))
}

function receiverTypes() {
  const types = {
    'node:events.once[Symbol.toStringTag]': 'value',
    'node:events.EventEmitter': 'constructor',
    'node:events.EventEmitterAsyncResource': 'constructor',
    'node:domain.Domain': 'constructor',
    'node:domain.Domain.prototype.members': 'value',
    'node:domain.active': 'value',
    ...paths('node:domain', 'call', 'create createDomain'),
    ...paths('node:domain.Domain.prototype', 'call', 'enter exit add remove run bind intercept'),
    ...paths('node:events.EventEmitterAsyncResource.prototype', 'getter', 'asyncId triggerAsyncId asyncResource'),
    'node:events.EventEmitterAsyncResource.prototype.emitDestroy': 'call',
  }
  for (const prefix of ['node:events', 'node:events.EventEmitter', 'node:events.EventEmitterAsyncResource', 'node:domain.Domain']) {
    Object.assign(types,
      paths(prefix, 'constructor', 'EventEmitter EventEmitterAsyncResource'),
      paths(prefix, 'call', 'init addAbortListener once on getEventListeners getMaxListeners listenerCount setMaxListeners'),
      paths(prefix, 'getter', 'defaultMaxListeners captureRejections'),
      paths(prefix, 'value', 'usingDomains captureRejectionSymbol kMaxEventTargetListeners kMaxEventTargetListenersWarned'),
      paths(prefix, 'event', 'errorMonitor'),
      paths(prefix + '.prototype', 'call', `
        setMaxListeners getMaxListeners emit addListener on prependListener once prependOnceListener
        removeListener off removeAllListeners listeners rawListeners listenerCount eventNames
      `))
  }
  return types
}

function review(label, run, verificationTypes, helper) {
  const id = 'behavior/review-' + label
  const apis = Object.keys(verificationTypes)
  const modules = [...new Set(apis.map(api => api.split('.')[0]))]
  return {
    id, filename: id + '.cjs', category: 'behavior', mode: 'default', modules, apis,
    verifiedApis: apis, verificationTypes,
    source: (helper ? helper.toString() + '\n' : '') + 'return await (' + run.toString() + ')(require)',
  }
}

export function eventReviewCases() {
  const { entries, resources, samples } = performanceTypes()
  return [
    review('event-receivers', eventReceivers, receiverTypes()),
    review('async-resources', asyncReceivers, {
      ...paths('node:async_hooks', 'constructor', 'AsyncResource AsyncLocalStorage'),
      ...paths('node:async_hooks', 'call', 'executionAsyncId triggerAsyncId executionAsyncResource createHook'),
      'node:async_hooks.asyncWrapProviders': 'value',
      'node:async_hooks.AsyncResource.bind': 'call',
      ...paths('node:async_hooks.AsyncResource.prototype', 'call', 'asyncId triggerAsyncId emitDestroy bind runInAsyncScope'),
      ...paths('node:async_hooks.AsyncLocalStorage', 'call', 'bind snapshot'),
      'node:async_hooks.AsyncLocalStorage.prototype.name': 'getter',
      ...paths('node:async_hooks.AsyncLocalStorage.prototype', 'call', 'run getStore exit disable enterWith withScope'),
    }),
    review('channel-receivers', channelReceivers, {
      ...paths('node:diagnostics_channel', 'call', 'channel hasSubscribers subscribe tracingChannel unsubscribe Channel[Symbol.hasInstance]'),
      'node:diagnostics_channel.Channel': 'constructor',
      'node:diagnostics_channel.Channel.prototype.hasSubscribers': 'getter',
      ...paths('node:diagnostics_channel.Channel.prototype', 'call', 'subscribe unsubscribe bindStore unbindStore publish runStores'),
    }),
    review('trace-categories', traceCategories, paths('node:trace_events', 'call', 'getEnabledCategories createTracing')),
    review('timer-receivers', timerReceivers, timerTypes()),
    review('performance-entries', performanceEntries, entries),
    review('resource-entries', resourceEntries, resources, verifyHybridDispatch),
    review('performance-samples', performanceSamples, samples),
  ]
}

// 处理由当前用例显式创建的资源，不推断引擎内部 Promise 的标识或生命周期。
async function asyncReceivers(require) {
  const assert = require('node:assert/strict')
  const hooks = require('node:async_hooks')
  const { AsyncResource, AsyncLocalStorage } = hooks
  assert.equal(hooks.asyncWrapProviders.NONE, 0)
  assert.equal(hooks.asyncWrapProviders.PROMISE, 27)
  assert.equal(Object.isFrozen(hooks.asyncWrapProviders), true)
  assert.throws(() => hooks.createHook({ init: 1 }), { code: 'ERR_ASYNC_CALLBACK' })
  assert.throws(() => new AsyncResource('sample', -2), { code: 'ERR_INVALID_ASYNC_ID' })
  const store = new AsyncLocalStorage({ name: 'tag', defaultValue: 'empty' })
  assert.equal(store.name, 'tag')
  const seen = []
  let tracked
  const hook = hooks.createHook({
    init(id, type, trigger) {
      if (type !== 'review-resource') return
      tracked = id
      seen.push(trigger)
    },
    before(id) { if (id === tracked) seen.push('before') },
    after(id) { if (id === tracked) seen.push('after') },
    destroy(id) { if (id === tracked) seen.push('destroy') },
  })
  hook.enable()
  try {
    const original = hooks.executionAsyncId()
    const resource = new AsyncResource('review-resource', { requireManualDestroy: true, triggerAsyncId: 13 })
    try {
      assert.equal(resource.asyncId(), tracked)
      assert.equal(resource.triggerAsyncId(), 13)
      const receiver = { n: 4 }
      function add(n) {
        assert.equal(hooks.executionAsyncResource(), resource)
        assert.equal(hooks.executionAsyncId(), tracked)
        assert.equal(hooks.triggerAsyncId(), 13)
        return this.n + n
      }
      assert.equal(resource.runInAsyncScope(add, receiver, 5), 9)
      assert.equal(resource.bind(add, receiver)(2), 6)
      assert.equal(hooks.executionAsyncId(), original)
    } finally {
      assert.equal(resource.emitDestroy(), resource)
    }
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(seen, [13, 'before', 'after', 'before', 'after', 'destroy'])
  } finally {
    hook.disable()
  }
  const current = () => store.getStore()
  const [bound, snapshot, staticBound] = store.run('inner', () => [
    AsyncLocalStorage.bind(current), AsyncLocalStorage.snapshot(), AsyncResource.bind(current, 'read'),
  ])
  store.enterWith('outer')
  try {
    assert.equal(current(), 'outer')
    assert.equal(bound(), 'inner')
    assert.equal(staticBound(), 'inner')
    assert.equal(snapshot(current), 'inner')
    assert.equal(store.exit(current), undefined)
    const scope = store.withScope('local')
    try {
      assert.equal(current(), 'local')
      assert.throws(() => store.run('error', () => { throw Error('failure') }), /failure/)
      assert.equal(current(), 'local')
    } finally {
      scope[Symbol.dispose]()
    }
    assert.equal(current(), 'outer')
  } finally {
    store.disable()
  }
  assert.equal(current(), 'empty')
  return 'ok'
}

// 绑定存储仅覆盖 runStores 包围的调用，退订最后一个订阅者后恢复非活动状态。
async function channelReceivers(require) {
  const assert = require('node:assert/strict')
  const dc = require('node:diagnostics_channel')
  const { AsyncLocalStorage } = require('node:async_hooks')
  const key = Symbol('review')
  const channel = new dc.Channel(key)
  assert.equal(dc.channel(key), channel)
  assert.ok(channel instanceof dc.Channel)
  assert.equal(dc.Channel[Symbol.hasInstance]({}), false)
  assert.throws(() => dc.channel(5), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => channel.subscribe(null), { code: 'ERR_INVALID_ARG_TYPE' })
  const store = new AsyncLocalStorage()
  const calls = []
  const report = (value, name) => calls.push([value, name, store.getStore()])
  dc.subscribe(key, report)
  assert.equal(dc.hasSubscribers(key), true)
  channel.publish(1)
  assert.equal(dc.unsubscribe(key, report), true)
  assert.equal(channel.hasSubscribers, false)
  channel.bindStore(store, n => 2 * n)
  channel.subscribe(report)
  try {
    const result = channel.runStores(3, function (n) {
      return this.x + store.getStore() + n
    }, { x: 2 }, 4)
    assert.equal(result, 12)
    assert.equal(store.getStore(), undefined)
    assert.deepEqual(calls, [[1, key, undefined], [3, key, 6]])
  } finally {
    assert.equal(channel.unsubscribe(report), true)
    assert.equal(channel.unbindStore(store), true)
  }
  assert.equal(channel.unsubscribe(report), false)
  assert.equal(channel.hasSubscribers, false)
  const trace = dc.tracingChannel('review')
  const phases = []
  const listener = {
    start: () => phases.push('start'),
    error: data => phases.push(data.error.message),
    end: () => phases.push('end'),
  }
  trace.subscribe(listener)
  try {
    assert.equal(trace.traceSync(() => 3), 3)
    assert.throws(() => trace.traceSync(() => { throw Error('failed') }), /failed/)
    assert.deepEqual(phases, ['start', 'end', 'start', 'failed', 'end'])
  } finally {
    trace.unsubscribe(listener)
  }
  return 'ok'
}

// 只切换当前隔离用例自定义的追踪类别，不将类别登记当作原生追踪文件采集。
async function traceCategories(require) {
  const assert = require('node:assert/strict')
  const trace = require('node:trace_events')
  const prior = trace.getEnabledCategories()
  const category = 'review.events.local'
  const tracker = trace.createTracing({ categories: [category] })
  assert.equal(tracker.enabled, false)
  assert.equal(tracker.categories, category)
  try {
    tracker.enable()
    assert.ok(trace.getEnabledCategories().split(',').includes(category))
  } finally {
    tracker.disable()
  }
  assert.equal(trace.getEnabledCategories(), prior)
  for (const input of [null, [], {}, { categories: '' }, { categories: ['test', 1] }]) {
    assert.throws(() => trace.createTracing(input), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  assert.throws(() => trace.createTracing({ categories: [] }), { code: 'ERR_TRACE_EVENTS_CATEGORY_REQUIRED' })
  return 'ok'
}

// 实际等待触发、取消和生成器收尾，不使用绝对时间作为成功判据。
async function timerReceivers(require) {
  const assert = require('node:assert/strict')
  const timers = require('node:timers')
  const { promisify } = require('node:util')
  const calls = []
  timers.clearTimeout(timers.setTimeout(() => calls.push('cancelled'), 1))
  timers.clearImmediate(timers.setImmediate(() => calls.push('cancelled')))
  await new Promise(resolve => timers.setTimeout(resolve, 1, 'timeout')).then(value => calls.push(value))
  await new Promise(resolve => timers.setImmediate(resolve, 'immediate')).then(value => calls.push(value))
  await new Promise(resolve => {
    const timer = timers.setInterval(value => {
      calls.push(value)
      timers.clearInterval(timer)
      resolve()
    }, 1, 'interval')
  })
  assert.throws(() => timers.setTimeout(null), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(await timers.setTimeout[promisify.custom](1, 'a'), 'a')
  assert.equal(await timers.setImmediate[promisify.custom]('b'), 'b')
  assert.equal(timers.promises, require('node:timers/promises'))
  for (const api of [timers.promises, require('node:timers/promises')]) {
    assert.equal(await api.setTimeout(1, 12), 12)
    assert.equal(await api.setImmediate(23), 23)
    assert.equal(await api.scheduler.wait(1), undefined)
    assert.equal(await api.scheduler.yield(), undefined)
    await assert.rejects(api.setTimeout('1'), { code: 'ERR_INVALID_ARG_TYPE' })
    const signal = AbortSignal.abort('stop')
    await assert.rejects(api.setImmediate(1, { signal }), { code: 'ABORT_ERR', cause: 'stop' })
    const iterator = api.setInterval(1, 34)
    assert.equal(Object.getPrototypeOf(iterator), api.setInterval.prototype)
    assert.equal(api.setInterval[Symbol.toStringTag], 'AsyncGeneratorFunction')
    assert.equal(api.setInterval.prototype[Symbol.toStringTag], 'AsyncGenerator')
    assert.equal(iterator[Symbol.asyncIterator](), iterator)
    try {
      assert.deepEqual(await iterator.next(), { value: 34, done: false })
    } finally {
      assert.deepEqual(await iterator.return(5), { value: 5, done: true })
    }
    const stopped = api.setInterval(1, 45)
    const failure = new Error('stop')
    await assert.rejects(stopped.throw(failure), error => error === failure)
    const disposed = api.setInterval(1, 56)
    await disposed.next()
    await disposed[Symbol.asyncDispose]()
    assert.equal((await disposed.next()).done, true)
    await assert.rejects(api.setInterval(1, null, { signal }).next(), { code: 'ABORT_ERR', cause: 'stop' })
  }
  assert.deepEqual(calls, ['timeout', 'immediate', 'interval'])
  return 'ok'
}

function timerTypes() {
  const types = {
    ...paths('node:timers', 'call', 'setTimeout clearTimeout setImmediate clearImmediate setInterval clearInterval'),
    'node:timers.setTimeout[Symbol.for("nodejs.util.promisify.custom")]': 'call',
    'node:timers.setImmediate[Symbol.for("nodejs.util.promisify.custom")]': 'call',
    'node:timers.promises': 'getter',
  }
  for (const prefix of ['node:timers.promises', 'node:timers/promises']) {
    Object.assign(types,
      paths(prefix, 'call', 'setTimeout setImmediate setInterval'),
      paths(prefix, 'value', 'scheduler setInterval.prototype setInterval[Symbol.toStringTag] setInterval.prototype[Symbol.toStringTag]'),
      paths(prefix + '.setInterval', 'call', 'prototype.next prototype.return prototype.throw prototype[Symbol.asyncIterator] prototype[Symbol.asyncDispose]'))
  }
  return types
}

// 通过公开工厂和观察器取得真实条目。只有直接构造会被拒绝的类型单列为 error。
async function performanceEntries(require) {
  const assert = require('node:assert/strict')
  const api = require('node:perf_hooks')
  const { performance: perf, Performance, PerformanceEntry, PerformanceMark, PerformanceMeasure,
    PerformanceResourceTiming, PerformanceObserver, PerformanceObserverEntryList } = api
  const custom = require('node:util').inspect.custom
  function checkType(value, Type) {
    assert.ok(value instanceof Type)
    assert.equal(value[Symbol.toStringTag], Type.name)
    assert.ok(value[custom](1, { depth: 2 }).startsWith(Type.name + ' '))
  }
  for (const Type of [Performance, PerformanceEntry, PerformanceMeasure, PerformanceResourceTiming, PerformanceObserverEntryList]) {
    assert.throws(() => new Type(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
  }
  assert.throws(() => new PerformanceObserver(null), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => new PerformanceMark(), { code: 'ERR_MISSING_ARGS' })
  assert.equal(Performance[Symbol.for('nodejs.event_target')], true)
  checkType(perf, Performance)
  assert.equal(Object.getPrototypeOf(perf), Performance.prototype)
  assert.equal(perf.nodeTiming.entryType, 'node')
  assert.equal(perf.toJSON().nodeTiming, perf.nodeTiming)
  assert.equal(perf.toJSON().timeOrigin, perf.timeOrigin)
  assert.ok(perf.timeOrigin > 0)
  assert.ok(perf.now() >= 0)
  assert.equal(api.constants.NODE_PERFORMANCE_GC_MAJOR, 4)
  assert.equal(api.constants.NODE_PERFORMANCE_GC_MINOR, 1)
  assert.ok(PerformanceObserver.supportedEntryTypes.includes('mark'))
  const markName = 'review-start'
  const measureName = 'review-span'
  let deliver
  const pending = new Promise(resolve => { deliver = resolve })
  const observer = new PerformanceObserver(list => deliver(list))
  assert.throws(() => observer.observe(), { code: 'ERR_MISSING_ARGS' })
  observer.observe({ entryTypes: ['mark', 'measure'] })
  try {
    checkType(observer, PerformanceObserver)
    const unlisted = new PerformanceMark('direct', { startTime: 1 })
    assert.equal(unlisted.name, 'direct')
    assert.deepEqual(perf.getEntriesByName('direct'), [])
    const detail = { value: 4 }
    const mark = perf.mark(markName, { startTime: 3, detail })
    const measure = perf.measure(measureName, { start: markName, duration: 5, detail })
    detail.value++
    for (const [entry, Type, name, entryType, duration] of [
      [mark, PerformanceMark, markName, 'mark', 0], [measure, PerformanceMeasure, measureName, 'measure', 5],
    ]) {
      checkType(entry, Type)
      assert.ok(entry instanceof PerformanceEntry)
      assert.ok(PerformanceEntry.prototype[custom].call(entry, 1, { depth: 2 }).startsWith(Type.name + ' '))
      assert.equal(entry.name, name)
      assert.equal(entry.entryType, entryType)
      assert.equal(entry.startTime, 3)
      assert.equal(entry.duration, duration)
      assert.deepEqual(entry.detail, { value: 4 })
      const base = { name, entryType, startTime: 3, duration }
      assert.deepEqual(PerformanceEntry.prototype.toJSON.call(entry), base)
      assert.deepEqual(entry.toJSON(), { ...base, detail: { value: 4 } })
      assert.ok(perf.getEntries().includes(entry))
      assert.ok(perf.getEntriesByType(entryType).includes(entry))
      assert.equal(perf.getEntriesByName(name, entryType)[0], entry)
    }
    const list = await pending
    checkType(list, PerformanceObserverEntryList)
    assert.deepEqual(list.getEntries(), [mark, measure])
    assert.deepEqual(list.getEntriesByName(markName, 'mark'), [mark])
    assert.deepEqual(list.getEntriesByType('measure'), [measure])
    assert.throws(() => list.getEntriesByName(), { code: 'ERR_MISSING_ARGS' })
    const second = perf.mark(markName)
    assert.deepEqual(observer.takeRecords(), [second])
    assert.deepEqual(observer.takeRecords(), [])
    assert.throws(() => perf.mark('bad', { startTime: -1 }), { code: 'ERR_PERFORMANCE_INVALID_TIMESTAMP' })
    assert.throws(() => perf.measure('bad', { start: 1, end: 2, duration: 3 }), { code: 'ERR_PERFORMANCE_MEASURE_INVALID_OPTIONS' })
  } finally {
    observer.disconnect()
    perf.clearMarks('direct')
    perf.clearMarks(markName)
    perf.clearMeasures(measureName)
  }
  assert.deepEqual(perf.getEntriesByName(markName), [])
  assert.deepEqual(perf.getEntriesByName(measureName), [])
  assert.throws(() => perf.measure('missing', markName), { name: 'SyntaxError' })
  return 'ok'
}

// 手工传入 Resource Timing 数据，不发起网络请求。通过公开事件观察原型和实例的混合派发。
async function resourceEntries(require) {
  const assert = require('node:assert/strict')
  const { performance: perf, Performance, PerformanceResourceTiming } = require('node:perf_hooks')
  const custom = require('node:util').inspect.custom
  verifyHybridDispatch(assert, perf, Performance)
  const events = []
  const onFull = event => events.push(event.type)
  const onSample = event => events.push(event.type)
  perf.addEventListener('review', onSample)
  perf.onresourcetimingbufferfull = onFull
  try {
    assert.equal(perf.onresourcetimingbufferfull, onFull)
    assert.equal(perf.dispatchEvent(new Event('review')), true)
    perf.removeEventListener('review', onSample)
    perf.dispatchEvent(new Event('review'))
    perf.dispatchEvent(new Event('resourcetimingbufferfull'))
    assert.deepEqual(events, ['review', 'resourcetimingbufferfull'])
  } finally {
    perf.removeEventListener('review', onSample)
    perf.onresourcetimingbufferfull = null
  }
  const url = 'https://example.invalid/sample'
  const info = {
    startTime: 1, endTime: 19, finalServiceWorkerStartTime: 2, redirectStartTime: 3, redirectEndTime: 4,
    postRedirectStartTime: 5, finalNetworkRequestStartTime: 12, firstInterimNetworkResponseStartTime: 13,
    finalNetworkResponseStartTime: 14, encodedBodySize: 15, decodedBodySize: 16, renderBlocking: true,
    finalConnectionTimingInfo: {
      domainLookupStartTime: 6, domainLookupEndTime: 7, connectionStartTime: 8, connectionEndTime: 10,
      secureConnectionStartTime: 9, ALPNNegotiatedProtocol: 'h2',
    },
  }
  const body = { contentType: 'text/plain', contentEncoding: 'gzip' }
  const expected = {
    name: url, entryType: 'resource', startTime: 1, duration: 18, initiatorType: 'fetch', nextHopProtocol: 'h2',
    workerStart: 2, redirectStart: 3, redirectEnd: 4, fetchStart: 5, domainLookupStart: 6, domainLookupEnd: 7,
    connectStart: 8, secureConnectionStart: 9, connectEnd: 10, requestStart: 12, firstInterimResponseStart: 13,
    responseStart: 13, finalResponseHeadersStart: 14, responseEnd: 19, transferSize: 315, encodedBodySize: 15,
    decodedBodySize: 16, deliveryType: 'cache', responseStatus: 201, renderBlockingStatus: 'blocking', ...body,
  }
  assert.throws(() => perf.setResourceTimingBufferSize(), { code: 'ERR_MISSING_ARGS' })
  perf.setResourceTimingBufferSize(2)
  try {
    const resource = perf.markResourceTiming(info, url, 'fetch', globalThis, '', body, 201, 'cache')
    assert.ok(resource instanceof PerformanceResourceTiming)
    assert.equal(resource[Symbol.toStringTag], 'PerformanceResourceTiming')
    assert.ok(resource[custom](1, { depth: 2 }).startsWith('PerformanceResourceTiming '))
    for (const [key, value] of Object.entries(expected)) assert.equal(resource[key], value, key)
    assert.deepEqual(resource.toJSON(), expected)
    const local = perf.markResourceTiming(info, url, 'fetch', globalThis, 'local', body, 200)
    assert.equal(local.transferSize, 0)
    assert.deepEqual(perf.getEntriesByName(url, 'resource'), [resource, local])
  } finally {
    perf.clearResourceTimings(url)
    perf.setResourceTimingBufferSize(250)
  }
  assert.deepEqual(perf.getEntriesByName(url), [])
  return 'ok'
}

// 只核对可观测的启停状态、区间运算和样本，不要求两端拥有相同的调度时钟。
async function performanceSamples(require) {
  const assert = require('node:assert/strict')
  const api = require('node:perf_hooks')
  const { performance: perf } = api
  // CommonJS 文件顶层执行时，Node 的事件循环可能尚未开始。
  await new Promise(resolve => setImmediate(resolve))
  for (const receiver of [api, perf]) {
    const diff = receiver.eventLoopUtilization({ idle: 7, active: 8 }, { idle: 4, active: 7 })
    assert.deepEqual(diff, { idle: 3, active: 1, utilization: 0.25 })
    const histogram = api.createHistogram()
    const timed = receiver.timerify(async value => value + 2, { histogram })
    assert.equal(await timed(8), 10)
    assert.equal(histogram.count, 1)
    assert.throws(() => receiver.timerify(null), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  const histogram = api.createHistogram()
  histogram.record(7)
  histogram.record(9)
  const copy = api.importHistogram(histogram.export())
  histogram.reset()
  assert.deepEqual([copy.count, copy.min, copy.max], [2, 7, 9])
  assert.throws(() => api.importHistogram(new Uint8Array(1)), { code: 'ERR_INVALID_ARG_VALUE' })
  assert.throws(() => api.createHistogram({ lowest: 0 }), { code: 'ERR_OUT_OF_RANGE' })
  const window = api.createSlidingWindowHistogram({ chunks: 1, recordsPerChunk: 2, highest: 20 })
  window.record(1)
  const initial = window.snapshot()
  window.record(2n)
  const prior = window.snapshot()
  assert.equal(prior.diff(initial).count, 1)
  window.record(50)
  window.record(4)
  const current = window.snapshot()
  assert.equal(typeof current.record, 'undefined')
  assert.deepEqual([prior.count, prior.max, prior.exceeds], [2, 2, 0])
  assert.deepEqual([current.count, current.max, current.exceeds], [1, 4, 1])
  window.reset()
  assert.equal(window.snapshot().count, 0)
  const precise = api.createSlidingWindowHistogram({ chunks: 2, recordsPerChunk: 3, figures: 1 })
  precise.record(10000)
  assert.equal(precise.snapshot().max, 10239)
  assert.throws(() => window.record('1'), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => window.record(0), { code: 'ERR_OUT_OF_RANGE' })
  for (const [options, code] of [
    [{}, 'ERR_INVALID_ARG_TYPE'], [{ chunks: 1 }, 'ERR_INVALID_ARG_VALUE'],
    [{ chunks: 1025, recordsPerChunk: 1 }, 'ERR_OUT_OF_RANGE'],
    [{ chunks: 1, chunkDuration: 0 }, 'ERR_OUT_OF_RANGE'],
    [{ chunks: 1, recordsPerChunk: 1.5 }, 'ERR_OUT_OF_RANGE'],
    [{ chunks: 1, recordsPerChunk: 2, chunkDuration: 2 }, 'ERR_INVALID_ARG_VALUE'],
  ]) assert.throws(() => api.createSlidingWindowHistogram(options), { code })
  const monitor = api.monitorEventLoopDelay({ resolution: 2 })
  try {
    assert.equal(monitor.enable(), true)
    assert.equal(monitor.enable(), false)
    await new Promise(resolve => setTimeout(resolve, 15))
  } finally {
    assert.equal(monitor.disable(), true)
  }
  assert.equal(monitor.disable(), false)
  assert.throws(() => api.monitorEventLoopDelay({ resolution: 0 }), { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => api.monitorEventLoopDelay({ resolution: '1' }), { code: 'ERR_INVALID_ARG_TYPE' })
  return 'ok'
}

function performanceTypes() {
  const base = 'node:perf_hooks'
  const entries = {
    ...paths(base, 'error', 'Performance PerformanceEntry PerformanceMeasure PerformanceResourceTiming PerformanceObserverEntryList'),
    ...paths(base, 'constructor', 'PerformanceMark PerformanceObserver'),
    ...paths(base, 'value', 'Performance[Symbol.for("nodejs.event_target")] performance constants'),
    ...paths(base + '.PerformanceObserver', 'getter', 'supportedEntryTypes'),
    ...paths(base + '.PerformanceObserver.prototype', 'call', 'observe takeRecords disconnect'),
    ...paths(base + '.PerformanceObserverEntryList.prototype', 'call', 'getEntries getEntriesByType getEntriesByName'),
  }
  const resources = {}
  const samples = paths(base, 'call', 'createHistogram createSlidingWindowHistogram importHistogram timerify monitorEventLoopDelay eventLoopUtilization')
  const custom = '[Symbol.for("nodejs.util.inspect.custom")]'
  for (const type of ['PerformanceEntry', 'PerformanceMark', 'PerformanceMeasure', 'PerformanceObserver', 'PerformanceObserverEntryList', 'PerformanceResourceTiming']) {
    const prefix = base + '.' + type + '.prototype'
    const types = type === 'PerformanceResourceTiming' ? resources : entries
    types[prefix + custom] = 'call'
    if (type !== 'PerformanceEntry') types[prefix + '[Symbol.toStringTag]'] = 'value'
    if (type.startsWith('PerformanceObserver')) continue
    types[prefix + '.toJSON'] = 'call'
    Object.assign(types, paths(prefix, 'getter', 'name entryType startTime duration'))
    if (type === 'PerformanceMark' || type === 'PerformanceMeasure') types[prefix + '.detail'] = 'getter'
  }
  Object.assign(resources, paths(base + '.PerformanceResourceTiming.prototype', 'getter', `
    initiatorType nextHopProtocol workerStart redirectStart redirectEnd fetchStart domainLookupStart domainLookupEnd
    connectStart connectEnd secureConnectionStart requestStart finalResponseHeadersStart firstInterimResponseStart
    responseStart responseEnd transferSize encodedBodySize decodedBodySize deliveryType responseStatus
    renderBlockingStatus contentType contentEncoding
  `))
  // performance 是公开的唯一合法接收者，原型与其继承路径对应同一次调用。
  for (const prefix of [base + '.performance', base + '.Performance.prototype']) {
    Object.assign(entries, paths(prefix, 'call', 'mark measure clearMarks clearMeasures getEntries getEntriesByName getEntriesByType now toJSON'))
    entries[prefix + '.timeOrigin'] = 'getter'
    entries[prefix + '.nodeTiming'] = 'value'
    entries[prefix + custom] = 'call'
    entries[prefix + '[Symbol.toStringTag]'] = 'value'
    Object.assign(resources, paths(prefix, 'call', 'markResourceTiming clearResourceTimings setResourceTimingBufferSize addEventListener removeEventListener dispatchEvent'))
    resources[prefix + '.onresourcetimingbufferfull'] = 'event'
    resources[prefix + '[Symbol.for("nodejs.internal.kHybridDispatch")]'] = 'event'
    Object.assign(samples, paths(prefix, 'call', 'timerify eventLoopUtilization'))
  }
  return { entries, resources, samples }
}
