const tag = '[Symbol.toStringTag]'
const inspect = '[Symbol.for("nodejs.util.inspect.custom")]'

function sample(name, run, types) {
  const id = 'behavior/global-' + name
  return {
    id, filename: id + '.cjs', category: 'behavior', modules: ['global'],
    apis: Object.keys(types), globalVerificationTypes: types,
    source: 'return await (' + run.toString() + ')(require)',
  }
}

function members(type, operation, ...names) {
  return Object.fromEntries(names.map(key => ['global.' + type + '.prototype' +
    (key.startsWith('[') ? '' : '.') + key, operation]))
}

// 用实际的 mark、measure 和观察器回调列表检查各自的接收者，基类调用显式指定原型。
async function timeline(require) {
  const assert = require('node:assert/strict')
  const custom = Symbol.for('nodejs.util.inspect.custom')
  function identify(value, Type) {
    assert.ok(value instanceof Type)
    assert.equal(value[Symbol.toStringTag], Type.name)
    assert.ok(value[custom](1, { depth: 2 }).startsWith(Type.name + ' '))
  }
  identify(performance, Performance)
  assert.equal(performance.nodeTiming.entryType, 'node')
  assert.equal(performance.toJSON().nodeTiming, performance.nodeTiming)
  assert.ok(performance.timeOrigin > 0)
  assert.equal(performance.toJSON().timeOrigin, performance.timeOrigin)
  assert.ok(performance.now() >= 0)
  assert.ok(PerformanceObserver.supportedEntryTypes.includes('mark'))
  const delivery = Promise.withResolvers()
  const observer = new PerformanceObserver(list => delivery.resolve(list))
  identify(observer, PerformanceObserver)
  observer.observe({ entryTypes: ['mark', 'measure'] })
  const name = 'global-mark'
  const span = 'global-duration'
  try {
    const detail = { n: 3 }
    const mark = performance.mark(name, { startTime: 1, detail })
    const measure = performance.measure(span, { start: name, duration: 4, detail })
    detail.n++
    for (const [entry, Type, title, kind, duration] of [
      [mark, PerformanceMark, name, 'mark', 0], [measure, PerformanceMeasure, span, 'measure', 4],
    ]) {
      identify(entry, Type)
      assert.ok(entry instanceof PerformanceEntry)
      const expected = { name: title, entryType: kind, startTime: 1, duration }
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(entry[key], value)
        assert.equal(Reflect.get(PerformanceEntry.prototype, key, entry), value)
      }
      assert.equal(entry.detail.n, 3)
      assert.deepEqual(entry.toJSON(), { ...expected, detail: { n: 3 } })
      assert.deepEqual(PerformanceEntry.prototype.toJSON.call(entry), expected)
      assert.ok(PerformanceEntry.prototype[custom].call(entry, 1, { depth: 2 }).startsWith(Type.name + ' '))
      assert.ok(performance.getEntries().includes(entry))
      assert.deepEqual(performance.getEntriesByName(title, kind), [entry])
      assert.ok(performance.getEntriesByType(kind).includes(entry))
    }
    const list = await delivery.promise
    identify(list, PerformanceObserverEntryList)
    assert.deepEqual(list.getEntries(), [mark, measure])
    assert.deepEqual(list.getEntriesByName(name, 'mark'), [mark])
    assert.deepEqual(list.getEntriesByType('measure'), [measure])
    const next = performance.mark(name)
    assert.deepEqual(observer.takeRecords(), [next])
    assert.deepEqual(observer.takeRecords(), [])
    observer.disconnect()
    performance.mark(name)
    assert.deepEqual(observer.takeRecords(), [])
  } finally {
    observer.disconnect()
    performance.clearMarks(name)
    performance.clearMeasures(span)
  }
  assert.deepEqual(performance.getEntriesByName(name), [])
  assert.deepEqual(performance.getEntriesByName(span), [])
  return 'ok'
}

async function timing(require) {
  const assert = require('node:assert/strict')
  await new Promise(resolve => setImmediate(resolve))
  const delta = performance.eventLoopUtilization({ idle: 7, active: 8 }, { idle: 4, active: 7 })
  assert.deepEqual(delta, { idle: 3, active: 1, utilization: 0.25 })
  const observed = Promise.withResolvers()
  const observer = new PerformanceObserver(list => observed.resolve(list.getEntriesByType('function')))
  observer.observe({ entryTypes: ['function'] })
  try {
    const timed = performance.timerify(async function plus(value) { return this.base + value })
    assert.equal(await timed.call({ base: 3 }, 4), 7)
    const [entry] = await observed.promise
    assert.equal(entry.name, 'plus')
    assert.deepEqual(entry.detail, [4])
    assert.ok(entry.duration >= 0)
  } finally {
    observer.disconnect()
  }
  return 'ok'
}

// 只使用内存中的手工计时数据。缓冲区溢出事件由第二条记录触发，回调完成后清理。
async function resources(require) {
  const assert = require('node:assert/strict')
  const name = 'https://example.invalid/clock'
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
    name, entryType: 'resource', startTime: 1, duration: 18, initiatorType: 'fetch', nextHopProtocol: 'h2',
    workerStart: 2, redirectStart: 3, redirectEnd: 4, fetchStart: 5, domainLookupStart: 6, domainLookupEnd: 7,
    connectStart: 8, secureConnectionStart: 9, connectEnd: 10, requestStart: 12, firstInterimResponseStart: 13,
    responseStart: 13, finalResponseHeadersStart: 14, responseEnd: 19, transferSize: 315, encodedBodySize: 15,
    decodedBodySize: 16, deliveryType: 'cache', responseStatus: 201, renderBlockingStatus: 'blocking', ...body,
  }
  const events = []
  const handler = event => events.push(event.type)
  performance.setResourceTimingBufferSize(1)
  performance.onresourcetimingbufferfull = handler
  try {
    const record = performance.markResourceTiming(info, name, 'fetch', globalThis, '', body, 201, 'cache')
    assert.ok(record instanceof PerformanceResourceTiming)
    assert.equal(record[Symbol.toStringTag], 'PerformanceResourceTiming')
    const custom = Symbol.for('nodejs.util.inspect.custom')
    assert.ok(record[custom](1, { depth: 2 }).startsWith('PerformanceResourceTiming '))
    for (const [key, value] of Object.entries(expected)) assert.equal(record[key], value, key)
    assert.deepEqual(record.toJSON(), expected)
    const local = performance.markResourceTiming(info, name, 'fetch', globalThis, 'local', body, 200)
    assert.equal(local.transferSize, 0)
    assert.deepEqual(events, [])
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(events, ['resourcetimingbufferfull'])
    assert.deepEqual(performance.getEntriesByName(name), [record])
  } finally {
    performance.onresourcetimingbufferfull = null
    performance.clearResourceTimings(name)
    performance.setResourceTimingBufferSize(250)
  }
  assert.deepEqual(performance.getEntriesByName(name), [])
  return 'ok'
}

function eventHandler(require) {
  const assert = require('node:assert/strict')
  const seen = []
  const record = event => seen.push(event.type)
  performance.onresourcetimingbufferfull = record
  try {
    assert.equal(performance.onresourcetimingbufferfull, record)
    performance.addEventListener('sample', record)
    assert.equal(performance.dispatchEvent(new Event('sample')), true)
    performance.removeEventListener('sample', record)
    performance.dispatchEvent(new Event('sample'))
    performance.dispatchEvent(new Event('resourcetimingbufferfull'))
    assert.deepEqual(seen, ['sample', 'resourcetimingbufferfull'])
  } finally {
    performance.removeEventListener('sample', record)
    performance.onresourcetimingbufferfull = null
  }
  assert.equal(performance.onresourcetimingbufferfull, null)
  return 'ok'
}

function replaceHandler(require) {
  const assert = require('node:assert/strict')
  const seen = []
  const emit = () => performance.dispatchEvent(new Event('resourcetimingbufferfull'))
  try {
    performance.onresourcetimingbufferfull = () => seen.push('first')
    emit()
    performance.onresourcetimingbufferfull = () => seen.push('second')
    emit()
  } finally {
    performance.onresourcetimingbufferfull = null
  }
  emit()
  assert.deepEqual(seen, ['first', 'second'])
  return 'ok'
}

function address(require) {
  const assert = require('node:assert/strict')
  const href = 'https://a%20b:c%3Ad@site.example:8443/a%20b?n=1#part'
  const url = new URL(href)
  assert.equal(url[Symbol.toStringTag], 'URL')
  assert.equal(url.protocol, 'https:')
  assert.equal(url.host, 'site.example:8443')
  assert.equal(url.hostname, 'site.example')
  assert.equal(url.origin, 'https://site.example:8443')
  assert.equal(url.port, '8443')
  assert.equal(url.username, 'a%20b')
  assert.equal(url.password, 'c%3Ad')
  assert.equal(url.pathname, '/a%20b')
  assert.equal(url.search, '?n=1')
  assert.equal(url.searchParams.get('n'), '1')
  assert.equal(url.hash, '#part')
  assert.equal(url.href, href)
  assert.equal(url.toJSON(), href)
  assert.equal(url.toString(), href)
  assert.ok(url[Symbol.for('nodejs.util.inspect.custom')](1, {}).includes(href))
  assert.equal(URL.canParse('next', url), true)
  assert.equal(URL.parse('next', url).pathname, '/next')
  assert.equal(URL.canParse(':'), false)
  assert.equal(URL.parse(':'), null)
  return 'ok'
}

function updateAddress(require) {
  const assert = require('node:assert/strict')
  const url = new URL('http://example.org/')
  url.protocol = 'https'
  url.host = 'example.net:81'
  assert.equal(url.host, 'example.net:81')
  url.hostname = 'site.example'
  url.port = '8443'
  url.username = 'a b'
  url.password = 'c:d'
  url.pathname = '/a b'
  url.search = '?n=1'
  url.hash = 'part'
  assert.equal(url.href, 'https://a%20b:c%3Ad@site.example:8443/a%20b?n=1#part')
  const params = url.searchParams
  url.href = 'https://example.org/?n=2'
  assert.equal(url.searchParams, params)
  assert.equal(params.get('n'), '2')
  assert.throws(() => { url.href = ':' }, { code: 'ERR_INVALID_URL' })
  return 'ok'
}

async function objectUrl(require) {
  const assert = require('node:assert/strict')
  const { resolveObjectURL } = require('node:buffer')
  const key = URL.createObjectURL(new Blob(['offline']))
  try {
    assert.match(key, /^blob:nodedata:/)
    assert.equal(await resolveObjectURL(key).text(), 'offline')
  } finally {
    URL.revokeObjectURL(key)
  }
  assert.equal(resolveObjectURL(key), undefined)
  return 'ok'
}

function search(require) {
  const assert = require('node:assert/strict')
  const params = new URLSearchParams('?z=1&a=a+b&z=2')
  assert.equal(params[Symbol.toStringTag], 'URLSearchParams')
  params.append('z', '1')
  assert.equal(params.size, 4)
  assert.deepEqual(params.getAll('z'), ['1', '2', '1'])
  assert.equal(params.get('a'), 'a b')
  params.delete('z', '1')
  assert.equal(params.has('z', '1'), false)
  params.set('a', '+')
  params.sort()
  const expected = [['a', '+'], ['z', '2']]
  assert.deepEqual([...params.entries()], expected)
  assert.deepEqual([...params.keys()], ['a', 'z'])
  assert.deepEqual([...params.values()], ['+', '2'])
  assert.deepEqual([...params[Symbol.iterator]()], expected)
  const visited = []
  params.forEach((value, key, owner) => {
    assert.equal(owner, params)
    visited.push([key, value])
  })
  assert.deepEqual(visited, expected)
  assert.equal(params.toString(), 'a=%2B&z=2')
  const custom = Symbol.for('nodejs.util.inspect.custom')
  assert.equal(params[custom](1, { breakLength: 100 }), "URLSearchParams { 'a' => '+', 'z' => '2' }")
  return 'ok'
}

function patterns(require) {
  const assert = require('node:assert/strict')
  const pattern = new URLPattern({ protocol: 'https', hostname: ':sub.example.org', pathname: '/books/:id(\\d+)' })
  assert.equal(pattern[Symbol.toStringTag], 'URLPattern')
  assert.equal(pattern.protocol, 'https')
  assert.equal(pattern.hostname, ':sub.example.org')
  assert.equal(pattern.pathname, '/books/:id(\\d+)')
  for (const key of ['username', 'password', 'port', 'search', 'hash']) assert.equal(pattern[key], '*')
  assert.equal(pattern.hasRegExpGroups, true)
  const match = 'https://a.example.org/books/42'
  assert.equal(pattern.test(match), true)
  assert.equal(pattern.test(match + 'x'), false)
  assert.equal(pattern.exec(match).pathname.groups.id, '42')
  assert.equal(pattern.exec(match + 'x'), null)
  return 'ok'
}

export function globalTimingUrlCases() {
  const records = {
    ...members('Performance', 'call', 'clearMarks', 'clearMeasures', 'getEntries', 'getEntriesByName', 'getEntriesByType',
      'mark', 'measure', 'now', 'toJSON', inspect),
    ...members('Performance', 'value', 'nodeTiming', tag),
    ...members('Performance', 'getter', 'timeOrigin'),
    ...members('PerformanceObserver', 'call', 'disconnect', 'observe', 'takeRecords', inspect),
    ...members('PerformanceObserver', 'value', tag),
    ...members('PerformanceObserverEntryList', 'call', 'getEntries', 'getEntriesByName', 'getEntriesByType', inspect),
    ...members('PerformanceObserverEntryList', 'value', tag),
    'global.PerformanceObserver.supportedEntryTypes': 'getter',
  }
  for (const type of ['PerformanceEntry', 'PerformanceMark', 'PerformanceMeasure']) {
    Object.assign(records,
      members(type, 'getter', 'name', 'entryType', 'duration', 'startTime'),
      members(type, 'call', 'toJSON', inspect))
    if (type !== 'PerformanceEntry') Object.assign(records, members(type, 'getter', 'detail'), members(type, 'value', tag))
  }
  const fields = ['protocol', 'hash', 'host', 'hostname', 'port', 'pathname', 'search', 'username', 'password', 'href']
  return [
    sample('timeline', timeline, records),
    sample('timerify', timing, members('Performance', 'call', 'eventLoopUtilization', 'timerify')),
    sample('resource-timing', resources, {
      ...members('Performance', 'call', 'clearResourceTimings', 'markResourceTiming', 'setResourceTimingBufferSize'),
      ...members('Performance', 'event', 'onresourcetimingbufferfull'),
      ...members('PerformanceResourceTiming', 'call', 'toJSON', inspect),
      ...members('PerformanceResourceTiming', 'value', tag),
      ...members('PerformanceResourceTiming', 'getter', 'name', 'entryType', 'startTime', 'duration', 'initiatorType',
        'nextHopProtocol', 'workerStart', 'redirectStart', 'redirectEnd', 'fetchStart', 'domainLookupStart',
        'domainLookupEnd', 'connectStart', 'secureConnectionStart', 'connectEnd', 'requestStart', 'firstInterimResponseStart',
        'responseStart', 'finalResponseHeadersStart', 'responseEnd', 'transferSize', 'encodedBodySize', 'decodedBodySize',
        'deliveryType', 'responseStatus', 'renderBlockingStatus', 'contentType', 'contentEncoding'),
    }),
    sample('performance-events', eventHandler, {
      ...members('Performance', 'event', 'addEventListener', 'dispatchEvent', 'removeEventListener'),
      ...members('Performance', 'getter', 'onresourcetimingbufferfull'),
    }),
    sample('performance-replace', replaceHandler, members('Performance', 'setter', 'onresourcetimingbufferfull')),
    sample('url-read', address, {
      ...members('URL', 'getter', ...fields, 'origin', 'searchParams'),
      ...members('URL', 'call', 'toJSON', 'toString', inspect),
      ...members('URL', 'value', tag),
      'global.URL.canParse': 'call', 'global.URL.parse': 'call',
    }),
    sample('url-write', updateAddress, members('URL', 'setter', ...fields)),
    sample('url-object', objectUrl, { 'global.URL.createObjectURL': 'call', 'global.URL.revokeObjectURL': 'call' }),
    sample('url-search', search, {
      ...members('URLSearchParams', 'getter', 'size'),
      ...members('URLSearchParams', 'value', tag),
      ...members('URLSearchParams', 'call', 'append', 'delete', 'entries', 'forEach', 'get', 'getAll', 'has',
        'keys', 'set', 'sort', 'toString', 'values', inspect, '[Symbol.iterator]'),
    }),
    sample('url-pattern', patterns, {
      ...members('URLPattern', 'getter', 'protocol', 'username', 'password', 'hostname', 'port', 'pathname',
        'search', 'hash', 'hasRegExpGroups'),
      ...members('URLPattern', 'call', 'exec', 'test'),
      ...members('URLPattern', 'value', tag),
    }),
  ]
}
