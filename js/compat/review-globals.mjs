// 直接使用每个会话的全局入口。命名模块仅提供断言工具。
async function globalSession(require) {
  const assert = require('node:assert/strict')
  const g = globalThis
  assert.equal(g.global, g)
  assert.equal(typeof g.console.log, 'function')
  assert.equal(g.console, console)
  assert.equal(g.process, process)
  assert.equal(typeof g.process.cwd(), 'string')
  assert.ok(g.navigator instanceof g.Navigator)
  assert.equal(g.navigator.languages[0], g.navigator.language)
  assert.equal(typeof g.navigator.userAgent, 'string')
  assert.equal(Reflect.get(g.Navigator.prototype, 'language', g.navigator), g.navigator.language)
  assert.ok(g.crypto instanceof g.Crypto)
  assert.ok(g.crypto.subtle instanceof g.SubtleCrypto)
  assert.equal(Reflect.get(g.Crypto.prototype, 'subtle', g.crypto), g.crypto.subtle)
  const data = g.Buffer.from('测试', 'utf8')
  assert.equal(g.Buffer.isBuffer(data), true)
  assert.equal(data.toString('hex'), 'e6b58be8af95')
  assert.equal(g.atob(g.btoa('abc\x00\xff')), 'abc\x00\xff')
  assert.throws(() => g.atob('!'), { name: 'InvalidCharacterError' })
  const original = { nested: [1] }
  original.self = original
  const copy = g.structuredClone(original)
  assert.equal(copy.self, copy)
  assert.notEqual(copy.nested, original.nested)
  assert.throws(() => g.structuredClone(() => {}), { name: 'DataCloneError' })
  const order = []
  g.queueMicrotask(() => order.push('microtask'))
  order.push('sync')
  g.clearTimeout(g.setTimeout(() => order.push('cancel'), 1))
  g.clearImmediate(g.setImmediate(() => order.push('cancel')))
  await new Promise(resolve => g.setTimeout(resolve, 1, 'timeout')).then(value => order.push(value))
  await new Promise(resolve => g.setImmediate(resolve, 'immediate')).then(value => order.push(value))
  await new Promise(resolve => {
    const interval = g.setInterval(() => {
      order.push('interval')
      g.clearInterval(interval)
      resolve()
    }, 1)
  })
  assert.deepEqual(order, ['sync', 'microtask', 'timeout', 'immediate', 'interval'])
  assert.throws(() => g.queueMicrotask(1), { code: 'ERR_INVALID_ARG_TYPE' })
  return 'ok'
}

// 直接构造与工厂返回的实例分开记账。非法接收者应在解析消息内容或调用底层操作之前被拒绝。
async function restrictedConstructors(require) {
  const assert = require('node:assert/strict')
  const g = globalThis
  for (const Type of [
    g.AbortSignal, g.Navigator, g.Crypto, g.CryptoKey, g.SubtleCrypto,
    g.Performance, g.PerformanceEntry, g.PerformanceMeasure, g.PerformanceObserverEntryList, g.PerformanceResourceTiming,
    g.ReadableStreamDefaultController, g.ReadableByteStreamController, g.ReadableStreamBYOBRequest,
    g.WritableStreamDefaultController, g.TransformStreamDefaultController,
  ]) {
    assert.throws(() => new Type(), { name: 'TypeError', code: 'ERR_ILLEGAL_CONSTRUCTOR', message: 'Illegal constructor' })
  }
  assert.throws(() => new g.MessagePort(), { name: 'TypeError', code: 'ERR_CONSTRUCT_CALL_INVALID' })
  const invalid = name => ({
    name: 'TypeError', code: 'ERR_INVALID_THIS', message: 'Value of "this" must be of type ' + name,
  })
  for (const Type of [g.MessagePort, g.AbortSignal]) {
    const names = Type === g.MessagePort ? ['onmessage', 'onmessageerror'] : ['onabort']
    for (const name of names) {
      const field = Object.getOwnPropertyDescriptor(Type.prototype, name)
      assert.throws(() => field.get.call({}), invalid('EventTarget'))
      assert.throws(() => field.set.call({}, null), invalid('EventTarget'))
    }
  }
  const spoof = { aborted: false }
  assert.throws(() => g.AbortSignal.prototype.throwIfAborted.call(spoof), invalid('AbortSignal'))
  for (const method of ['start', 'ref', 'unref', 'hasRef', 'close', 'postMessage']) {
    assert.throws(() => g.MessagePort.prototype[method].call({}), { name: 'TypeError', message: 'Illegal invocation' })
  }
  for (const key of ['language', 'languages', 'hardwareConcurrency', 'locks', 'userAgent', 'platform']) {
    assert.throws(() => Reflect.get(g.Navigator.prototype, key, {}), TypeError)
  }
  for (const [Type, keys] of [
    [g.AbortSignal, ['aborted', 'reason']],
    [g.Crypto, ['subtle']],
    [g.CryptoKey, ['type', 'algorithm', 'extractable', 'usages']],
    [g.PerformanceEntry, ['name', 'entryType', 'startTime', 'duration']],
    [g.PerformanceMeasure, ['detail']],
    [g.PerformanceResourceTiming, ['initiatorType']],
  ]) {
    for (const key of keys) assert.throws(() => Reflect.get(Type.prototype, key, {}), invalid(Type.name))
  }
  await assert.rejects(g.SubtleCrypto.prototype.digest.call({}), invalid('SubtleCrypto'))
  assert.throws(() => g.Performance.prototype.now.call({}), invalid('Performance'))
  assert.throws(() => g.PerformanceObserverEntryList.prototype.getEntries.call({}), invalid('PerformanceObserverEntryList'))
  for (const [Type, keys] of [
    [g.ReadableStreamDefaultController, ['desiredSize', 'close', 'enqueue', 'error']],
    [g.ReadableByteStreamController, ['byobRequest', 'desiredSize', 'close', 'enqueue', 'error']],
    [g.ReadableStreamBYOBRequest, ['view', 'respond', 'respondWithNewView']],
    [g.WritableStreamDefaultController, ['signal', 'error']],
    [g.TransformStreamDefaultController, ['desiredSize', 'enqueue', 'error', 'terminate']],
  ]) {
    const expected = Type === g.ReadableStreamDefaultController ? TypeError : invalid(Type.name)
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(Type.prototype, key)
      const method = field.get ?? field.value
      assert.throws(() => method.call({}), expected)
      assert.throws(() => method.call(Object.create(Type.prototype)), expected)
    }
  }
  return 'ok'
}

// 只发送会话内的消息，WebSocket 的协议校验必须在建立连接前执行。
async function globalEvents(require) {
  const assert = require('node:assert/strict')
  const g = globalThis
  const controller = new g.AbortController()
  assert.ok(controller.signal instanceof g.AbortSignal)
  const reason = new g.DOMException('stop', 'AbortError')
  const stopped = g.AbortSignal.abort(reason)
  assert.equal(stopped.aborted, true)
  assert.throws(() => stopped.throwIfAborted(), error => error === reason)
  const both = g.AbortSignal.any([controller.signal, stopped])
  assert.equal(both.reason, reason)
  assert.equal(g.AbortSignal.any([]).aborted, false)
  const target = new g.EventTarget()
  const data = []
  target.addEventListener('custom', event => {
    data.push(event.detail)
    event.preventDefault()
  }, { signal: controller.signal })
  const event = new g.CustomEvent('custom', { detail: 3, cancelable: true })
  assert.ok(event instanceof g.Event)
  assert.equal(target.dispatchEvent(event), false)
  controller.abort(reason)
  assert.equal(controller.signal.reason, reason)
  assert.throws(() => controller.signal.throwIfAborted(), error => error === reason)
  assert.equal(target.dispatchEvent(new g.Event('custom')), true)
  assert.deepEqual(data, [3])
  assert.equal(new g.MessageEvent('message', { data: 4 }).data, 4)
  const closed = new g.CloseEvent('close', { code: 1000, reason: 'ok', wasClean: true })
  assert.deepEqual([closed.code, closed.reason, closed.wasClean], [1000, 'ok', true])
  assert.throws(() => new g.WebSocket('data:text/plain,local'), { name: 'SyntaxError' })
  const { port1, port2 } = new g.MessageChannel()
  const source = new g.BroadcastChannel('review-globals')
  const sink = new g.BroadcastChannel('review-globals')
  try {
    assert.ok(port1 instanceof g.MessagePort)
    assert.ok(port2 instanceof g.MessagePort)
    const direct = new Promise(resolve => { port2.onmessage = event => resolve(event.data) })
    const copied = new Promise(resolve => { sink.onmessage = event => resolve(event.data) })
    const payload = { n: 7 }
    g.MessagePort.prototype.postMessage.call(port1, payload)
    source.postMessage(payload)
    payload.n++
    assert.deepEqual(await direct, { n: 7 })
    assert.deepEqual(await copied, { n: 7 })
  } finally {
    source.close()
    sink.close()
    port1.close()
    port2.close()
  }
  assert.throws(() => source.postMessage(1), { name: 'InvalidStateError' })
  return 'ok'
}

// 使用 data: 和本地构造的数据体，禁止依赖外部服务。
async function globalFetch(require) {
  const assert = require('node:assert/strict')
  const g = globalThis
  const params = new g.URLSearchParams([['message', 'a b'], ['message', '+']])
  const url = new g.URL('/item/42?' + params, 'https://example.invalid')
  assert.deepEqual(url.searchParams.getAll('message'), ['a b', '+'])
  const pattern = new g.URLPattern({ pathname: '/item/:id' })
  assert.equal(pattern.exec(url.href).pathname.groups.id, '42')
  const blob = new g.Blob(['a', 'b'], { type: 'TEXT/PLAIN' })
  const file = new g.File([blob, 'c'], 'note.txt', { lastModified: 7, type: blob.type })
  assert.equal(file.lastModified, 7)
  assert.equal(await file.text(), 'abc')
  const form = new g.FormData()
  form.append('file', file)
  form.append('key', 'one')
  form.append('key', 'two')
  assert.deepEqual(form.getAll('key'), ['one', 'two'])
  assert.equal(form.get('file').name, 'note.txt')
  const headers = new g.Headers({ 'X-Flag': '  1  ' })
  assert.equal(headers.get('x-flag'), '1')
  const request = new g.Request('data:text/plain;charset=utf-8,%E6%B5%8B%E8%AF%95', { headers })
  assert.equal(request.headers.get('X-Flag'), '1')
  const result = await g.fetch(request)
  assert.ok(result instanceof g.Response)
  assert.equal(await result.clone().text(), '测试')
  assert.equal(await result.text(), '测试')
  await assert.rejects(result.text(), TypeError)
  const value = new g.Response(blob, { status: 201 })
  assert.equal(value.status, 201)
  assert.equal(await value.text(), 'ab')
  assert.throws(() => new g.Request(request.url, { body: 'bad' }), TypeError)
  assert.throws(() => new g.Response(null, { status: 99 }), RangeError)
  return 'ok'
}

// 检查各自原型上的只读成员与品牌校验。地址只作标识，全程不建立连接。
async function fetchPrototypes(require) {
  const assert = require('node:assert/strict')
  const { inspect } = require('node:util')
  const methods = ['clone', 'blob', 'arrayBuffer', 'text', 'json', 'formData', 'bytes']
  const all = [
    [Request, new Request('data:,empty'), [
      'method', 'url', 'headers', 'destination', 'referrer', 'referrerPolicy', 'mode', 'credentials', 'cache',
      'redirect', 'integrity', 'keepalive', 'isReloadNavigation', 'isHistoryNavigation', 'signal', 'body', 'bodyUsed', 'duplex',
    ]],
    [Response, new Response(), ['type', 'url', 'redirected', 'status', 'ok', 'statusText', 'headers', 'body', 'bodyUsed']],
  ]
  const illegal = { name: 'TypeError', code: 'ERR_INVALID_THIS', message: 'Illegal invocation' }
  const emptyRequest = all[0][1]
  assert.deepEqual([
    emptyRequest.method, emptyRequest.url, emptyRequest.destination, emptyRequest.referrer, emptyRequest.referrerPolicy,
    emptyRequest.mode, emptyRequest.credentials, emptyRequest.cache, emptyRequest.redirect, emptyRequest.integrity,
    emptyRequest.keepalive, emptyRequest.isReloadNavigation, emptyRequest.isHistoryNavigation, emptyRequest.duplex,
  ], ['GET', 'data:,empty', '', 'about:client', '', 'cors', 'same-origin', 'default', 'follow', '', false, false, false, 'half'])
  assert.equal(emptyRequest.signal.aborted, false)
  const emptyResponse = all[1][1]
  assert.deepEqual([
    emptyResponse.type, emptyResponse.url, emptyResponse.redirected, emptyResponse.status, emptyResponse.ok, emptyResponse.statusText,
  ], ['default', '', false, 200, true, ''])
  for (const [Type, value, names] of all) {
    const proto = Type.prototype
    assert.equal(Object.getPrototypeOf(proto), Object.prototype)
    assert.deepEqual(Object.keys(value), [])
    const keys = [...names, ...methods]
    if (Type === Request) keys.push('attribute')
    assert.deepEqual(Object.keys(proto), keys)
    const wrong = Type === Request ? all[1][1] : all[0][1]
    for (const key of names) {
      const field = Object.getOwnPropertyDescriptor(proto, key)
      assert.ok(field.enumerable && field.configurable)
      assert.equal(field.set, undefined)
      assert.equal(field.get.call(value), value[key])
      assert.equal(Reflect.set(value, key, 1), false)
      assert.throws(() => field.get.call(wrong), illegal)
    }
    for (const name of methods) {
      if (name === 'clone') assert.throws(() => proto.clone.call(wrong), illegal)
      else await assert.rejects(proto[name].call(wrong), illegal)
    }
    assert.equal(value.body, null)
    assert.equal(await value.text(), '')
    assert.equal((await value.bytes()).length, 0)
    assert.equal(value.bodyUsed, false)
    assert.equal(value.clone().body, null)
    assert.equal(typeof proto[inspect.custom], 'function')
    const detail = inspect(value, { breakLength: Infinity })
    assert.ok(detail.startsWith(Type.name + ' {'))
    assert.ok(detail.includes('headers: Headers {}'))
    assert.ok(detail.includes(Type === Request ? 'signal: AbortSignal { aborted: false }' : 'body: null, bodyUsed: false'))
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(Request.prototype, 'attribute'), {
    value: undefined, configurable: false, writable: false, enumerable: true,
  })
  assert.throws(() => new Request(), { name: 'TypeError', message: 'Request constructor: 1 argument required, but 0 found.' })
  assert.throws(() => new Request(''), TypeError)
  assert.throws(() => new Request('data:,empty', { signal: {} }), TypeError)
  const trace = []
  function record(key, value) {
    return {
      toString() {
        trace.push(key)
        return value
      },
    }
  }
  const controller = new AbortController()
  const input = new Request(record('url', 'data:,query'), {
    method: record('method', 'post'), body: record('body', 'hello'), headers: { 'X-Data': 'value' },
    signal: controller.signal, integrity: record('integrity', 'metadata'), credentials: 'omit',
    referrer: 'data:,source', referrerPolicy: 'origin', redirect: 'manual',
  })
  assert.deepEqual(trace, ['url', 'body', 'integrity', 'method'])
  assert.equal(input.method, 'POST')
  const copy = input.clone()
  assert.notEqual(copy.signal, input.signal)
  assert.equal(copy.referrer, 'data:,source')
  assert.equal(copy.referrerPolicy, 'origin')
  assert.equal(copy.integrity, 'metadata')
  copy.headers.set('X-Data', 'copy')
  assert.equal(input.headers.get('X-Data'), 'value')
  const moved = new Request(input)
  assert.equal(input.bodyUsed, true)
  assert.equal(moved.referrer, 'about:client')
  assert.equal(moved.referrerPolicy, '')
  assert.deepEqual(await Promise.all([copy.text(), moved.text()]), ['hello', 'hello'])
  controller.abort('done')
  assert.equal(copy.signal.reason, 'done')
  assert.equal(moved.signal.reason, 'done')
  assert.throws(() => input.clone(), TypeError)
  await assert.rejects(copy.bytes(), TypeError)
  const response = new Response('payload', { status: 201.5, statusText: record('status', 'Created') })
  assert.equal(response.status, 201)
  assert.equal(response.statusText, 'Created')
  const clone = response.clone()
  assert.equal(await response.text(), 'payload')
  assert.equal(clone.bodyUsed, false)
  assert.equal(await clone.text(), 'payload')
  assert.throws(() => clone.clone(), { name: 'TypeError', message: 'Response.clone: Body has already been consumed.' })
  const form = new FormData()
  form.append('item', 'first')
  form.append('item', 'second')
  form.append('__proto__', 'literal')
  assert.equal(inspect(form, { breakLength: Infinity }), "FormData { item: [ 'first', 'second' ], ['__proto__']: 'literal' }")
  assert.equal(form.get('__proto__'), 'literal')
  return 'ok'
}

function paths(type, names, prefix = 'global') {
  return Object.fromEntries(names.trim().split(/\s+/).map(key => [prefix + '.' + key, type]))
}

function review(label, run, verificationTypes, verifiedBranches) {
  const id = 'behavior/review-' + label
  const apis = Object.keys(verificationTypes)
  const modules = [...new Set(apis.map(api => api.split('.')[0]))]
  return {
    id, filename: id + '.cjs', category: 'behavior', mode: 'default', modules, apis,
    ...(verifiedBranches ? { verifiedBranches } : {}),
    verifiedApis: apis, verificationTypes, source: 'return await (' + run.toString() + ')(require)',
  }
}

export function globalReviewCases() {
  return [
    review('global-session', globalSession, {
      ...paths('value', 'global console process navigator Navigator crypto Crypto SubtleCrypto Buffer'),
      ...paths('call', 'atob btoa structuredClone queueMicrotask setTimeout clearTimeout setImmediate clearImmediate setInterval clearInterval'),
    }, {
      'global.Navigator': 'navigator.language',
      'global.Crypto': 'crypto.subtle',
      'global.SubtleCrypto': 'crypto.subtle',
    }),
    review('global-constructor-rejections', restrictedConstructors, paths('error', `
      AbortSignal Navigator MessagePort Crypto CryptoKey SubtleCrypto
      Performance PerformanceEntry PerformanceMeasure PerformanceObserverEntryList PerformanceResourceTiming
      ReadableStreamDefaultController ReadableByteStreamController ReadableStreamBYOBRequest
      WritableStreamDefaultController TransformStreamDefaultController
    `)),
    review('global-events', globalEvents, {
      ...paths('constructor', 'AbortController DOMException EventTarget CustomEvent Event MessageEvent CloseEvent MessageChannel BroadcastChannel'),
      ...paths('call', 'AbortSignal'),
      ...paths('value', 'MessagePort'),
      ...paths('error', 'WebSocket'),
    }, {
      'global.AbortSignal': 'AbortSignal.abort',
      'global.MessagePort': 'MessageChannel.port1',
    }),
    review('global-fetch', globalFetch, {
      ...paths('constructor', 'URLSearchParams URL URLPattern Blob File FormData Headers Request Response'),
      ...paths('call', 'fetch'),
    }),
    review('global-fetch-prototypes', fetchPrototypes, paths('constructor', 'Request Response FormData')),
    review('global-streams', globalStreams, {
      ...paths('constructor', `
        ByteLengthQueuingStrategy CountQueuingStrategy ReadableStream ReadableStreamDefaultReader
        ReadableStreamBYOBReader WritableStream WritableStreamDefaultWriter TransformStream
        TextDecoder TextEncoder TextDecoderStream TextEncoderStream CompressionStream DecompressionStream
      `),
      ...paths('value', `
        ReadableStreamDefaultController ReadableByteStreamController ReadableStreamBYOBRequest
        WritableStreamDefaultController TransformStreamDefaultController
      `),
    }, {
      'global.ReadableStreamDefaultController': 'ReadableStream.start',
      'global.ReadableByteStreamController': 'ReadableStream.pull',
      'global.ReadableStreamBYOBRequest': 'ReadableByteStreamController.byobRequest',
      'global.WritableStreamDefaultController': 'WritableStream.write',
      'global.TransformStreamDefaultController': 'TransformStream.transform',
    }),
    review('global-performance', globalPerformance, {
      ...paths('constructor', 'PerformanceMark PerformanceObserver'),
      ...paths('value', 'performance Performance PerformanceEntry PerformanceMeasure PerformanceObserverEntryList PerformanceResourceTiming'),
    }, {
      'global.Performance': 'performance.now',
      'global.PerformanceEntry': 'PerformanceMark',
      'global.PerformanceMeasure': 'performance.measure',
      'global.PerformanceObserverEntryList': 'PerformanceObserver',
      'global.PerformanceResourceTiming': 'performance.markResourceTiming',
    }),
    review('executable-assets', executableAssets, {
      ...paths('call', 'isSea', 'node:sea'),
      ...paths('error', 'getAsset getRawAsset getAssetAsBlob getAssetKeys', 'node:sea'),
    }),
    review('serialization', serialization, serializationTypes()),
    review('engine-empty-flags', emptyFlags, paths('call', 'setFlagsFromString', 'node:v8')),
    review('current-context', currentContext, {
      ...paths('value', 'constants', 'node:vm'),
      ...paths('call', 'runInThisContext Script.prototype.runInThisContext Script.prototype.createCachedData', 'node:vm'),
    }),
    review('wasi-memory', wasiMemory, paths('call', 'finalizeBindings start', 'node:wasi.WASI.prototype')),
  ]
}

// 从公开流回调中获取控制器，按实例身份验证不可直接构造的对象。
async function globalStreams(require) {
  const assert = require('node:assert/strict')
  const g = globalThis
  const count = new g.CountQueuingStrategy({ highWaterMark: 2 })
  const bytes = new g.ByteLengthQueuingStrategy({ highWaterMark: 16 })
  assert.equal(count.size('item'), 1)
  assert.equal(bytes.size(new Uint8Array(7)), 7)
  let reason
  const stream = new g.ReadableStream({
    start(controller) {
      assert.ok(controller instanceof g.ReadableStreamDefaultController)
      g.ReadableStreamDefaultController.prototype.enqueue.call(controller, 3)
    },
    cancel(value) { reason = value },
  }, count)
  const reader = new g.ReadableStreamDefaultReader(stream)
  assert.throws(() => new g.ReadableStreamDefaultReader(stream), TypeError)
  assert.deepEqual(await reader.read(), { value: 3, done: false })
  await reader.cancel('complete')
  assert.equal(reason, 'complete')
  reader.releaseLock()
  const byob = new g.ReadableStream({
    type: 'bytes',
    pull(controller) {
      assert.ok(controller instanceof g.ReadableByteStreamController)
      const request = Reflect.get(g.ReadableByteStreamController.prototype, 'byobRequest', controller)
      assert.ok(request instanceof g.ReadableStreamBYOBRequest)
      request.view.set([4, 5])
      g.ReadableStreamBYOBRequest.prototype.respond.call(request, 2)
      controller.close()
    },
  })
  const byteReader = new g.ReadableStreamBYOBReader(byob)
  assert.deepEqual((await byteReader.read(new Uint8Array(4))).value, Uint8Array.of(4, 5))
  await byteReader.closed
  byteReader.releaseLock()
  const writes = []
  const output = new g.WritableStream({
    write(value, controller) {
      assert.ok(controller instanceof g.WritableStreamDefaultController)
      const signal = Reflect.get(g.WritableStreamDefaultController.prototype, 'signal', controller)
      assert.equal(signal.aborted, false)
      writes.push(...value)
    },
    close() { writes.push('closed') },
  }, bytes)
  const writer = new g.WritableStreamDefaultWriter(output)
  assert.throws(() => new g.WritableStreamDefaultWriter(output), TypeError)
  await writer.write(Uint8Array.of(7, 8))
  await writer.close()
  writer.releaseLock()
  assert.deepEqual(writes, [7, 8, 'closed'])
  const text = '编码✓'
  const encoded = new g.TextEncoder().encode(text)
  assert.equal(new g.TextDecoder().decode(encoded), text)
  const transform = new g.TransformStream({
    transform(chunk, controller) {
      assert.ok(controller instanceof g.TransformStreamDefaultController)
      g.TransformStreamDefaultController.prototype.enqueue.call(controller, chunk + '!')
    },
  })
  const source = new g.ReadableStream({
    start(controller) {
      controller.enqueue(encoded.slice(0, 1))
      controller.enqueue(encoded.slice(1))
      controller.close()
    },
  })
  const result = source.pipeThrough(new g.TextDecoderStream())
    .pipeThrough(transform)
    .pipeThrough(new g.TextEncoderStream())
    .pipeThrough(new g.CompressionStream('gzip'))
    .pipeThrough(new g.DecompressionStream('gzip'))
  assert.equal(await new g.Response(result).text(), text + '!')
  assert.throws(() => new g.CompressionStream('GZIP'), { code: 'ERR_INVALID_ARG_VALUE' })
  return 'ok'
}

async function globalPerformance(require) {
  const assert = require('node:assert/strict')
  const g = globalThis
  const perf = g.performance
  assert.ok(perf instanceof g.Performance)
  assert.ok(perf.now() >= 0)
  const first = new g.PerformanceMark('review-direct', { startTime: 1 })
  assert.ok(first instanceof g.PerformanceEntry)
  assert.equal(g.PerformanceEntry.prototype.toJSON.call(first).name, first.name)
  let deliver
  const pending = new Promise(resolve => { deliver = resolve })
  const observer = new g.PerformanceObserver(list => deliver(list))
  observer.observe({ type: 'measure' })
  const url = 'https://example.invalid/global'
  try {
    const measure = g.Performance.prototype.measure.call(perf, 'review-time', { start: first.name, duration: 6, detail: { step: 2 } })
    assert.ok(measure instanceof g.PerformanceMeasure)
    assert.equal(measure.duration, 6)
    assert.deepEqual(g.PerformanceMeasure.prototype.toJSON.call(measure).detail, { step: 2 })
    // 测量序列化读取普通字段，detail 只取自真实计时对象。
    const plain = { name: 'plain', entryType: 'measure', startTime: 1, duration: 2 }
    assert.deepEqual(g.PerformanceMeasure.prototype.toJSON.call({ ...plain, detail: 99 }), { ...plain, detail: undefined })
    const list = await pending
    assert.ok(list instanceof g.PerformanceObserverEntryList)
    assert.equal(g.PerformanceObserverEntryList.prototype.getEntriesByName.call(list, 'review-time')[0], measure)
    const resource = perf.markResourceTiming({ startTime: 1, endTime: 3 }, url, 'fetch', g, '', {}, 200)
    assert.ok(resource instanceof g.PerformanceResourceTiming)
    assert.equal(resource.duration, 2)
    assert.equal(g.PerformanceResourceTiming.prototype.toJSON.call(resource).name, url)
  } finally {
    observer.disconnect()
    perf.clearResourceTimings(url)
    perf.clearMeasures('review-time')
    perf.clearMarks(first.name)
  }
  return 'ok'
}

// 普通 Node 进程和运行库均没有单文件可执行应用的内嵌资源。
async function executableAssets(require) {
  const assert = require('node:assert/strict')
  const sea = require('node:sea')
  const absent = { code: 'ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION' }
  assert.equal(sea.isSea(), false)
  assert.throws(() => sea.getAssetKeys(), absent)
  for (const method of ['getAsset', 'getRawAsset', 'getAssetAsBlob']) {
    assert.throws(() => sea[method]('sample.txt'), absent)
    assert.throws(() => sea[method](null), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  assert.throws(() => sea.getAsset('sample.txt', 1), { code: 'ERR_INVALID_ARG_TYPE' })
  return 'ok'
}

// 两组序列化器各自产生和读取自己的线格式。只使用当前脚本构造的值和缓冲区。
async function serialization(require) {
  const assert = require('node:assert/strict')
  const v8 = require('node:v8')
  for (const [Writer, Reader] of [
    [v8.Serializer, v8.Deserializer], [v8.DefaultSerializer, v8.DefaultDeserializer],
  ]) {
    const source = Uint8Array.of(1, 2).buffer
    const receiver = Uint8Array.of(3, 4).buffer
    const writer = new Writer()
    writer.writeHeader()
    writer.writeUint32(300)
    writer.writeUint64(0x12345678, 0x9abcdef0)
    writer.writeDouble(-1.25)
    writer.writeRawBytes(Uint8Array.of(7, 8))
    writer.transferArrayBuffer(9, source)
    assert.equal(writer.writeValue(source), true)
    const wire = writer.releaseBuffer()
    assert.equal(Buffer.isBuffer(wire), true)
    const reader = new Reader(wire)
    assert.equal(reader.readHeader(), true)
    assert.equal(reader.getWireFormatVersion(), 15)
    assert.equal(reader.readUint32(), 300)
    assert.deepEqual(reader.readUint64(), [0x12345678, 0x9abcdef0])
    assert.equal(reader.readDouble(), -1.25)
    assert.deepEqual([...reader.readRawBytes(2)], [7, 8])
    reader.transferArrayBuffer(9, receiver)
    assert.equal(reader.readValue(), receiver)
    assert.throws(() => reader.readDouble(), /ReadDouble/)
    assert.throws(() => new Writer().transferArrayBuffer(1, null), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.throws(() => new Reader(wire).transferArrayBuffer(1, null), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  const original = { text: '测试', id: 12n, items: new Map([[1, 'value']]) }
  original.self = original
  const result = v8.deserialize(v8.serialize(original))
  assert.equal(result.self, result)
  assert.equal(result.text, original.text)
  assert.equal(result.id, 12n)
  assert.equal(result.items.get(1), 'value')
  assert.throws(() => v8.serialize(() => {}), /could not be cloned/)
  return 'ok'
}

// 空字符串不请求变更任何引擎设置。其他输入仅走参数校验。
async function emptyFlags(require) {
  const assert = require('node:assert/strict')
  const v8 = require('node:v8')
  assert.equal(v8.setFlagsFromString(''), undefined)
  for (const value of [undefined, null, false, 1, {}]) {
    assert.throws(() => v8.setFlagsFromString(value), { code: 'ERR_INVALID_ARG_TYPE', name: 'TypeError' })
  }
  return 'ok'
}

// 只使用常量算术，检验当前引擎会话对相同源码复用缓存。各端缓存格式不互通。
async function currentContext(require) {
  const assert = require('node:assert/strict')
  const vm = require('node:vm')
  assert.ok(Object.isFrozen(vm.constants))
  assert.equal(Object.getPrototypeOf(vm.constants), null)
  assert.equal(vm.constants.DONT_CONTEXTIFY.description, 'vm_context_no_contextify')
  assert.equal(vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER.description, 'vm_dynamic_import_main_context_default')
  const source = '7 * (2 + 4)'
  const original = new vm.Script(source)
  const base = Object.getPrototypeOf(vm.Script.prototype)
  assert.equal(base.constructor.name, 'ContextifyScript')
  assert.equal(Object.hasOwn(vm.Script.prototype, 'createCachedData'), false)
  const descriptor = Object.getOwnPropertyDescriptor(base, 'createCachedData')
  assert.equal(descriptor.value, original.createCachedData)
  assert.equal(descriptor.enumerable, true)
  assert.equal(descriptor.writable, true)
  assert.equal(descriptor.configurable, true)
  assert.equal(descriptor.value.length, 0)
  const data = original.createCachedData()
  assert.ok(Buffer.isBuffer(data) && data.length > 0)
  const reused = new vm.Script(source, { cachedData: data })
  assert.equal(reused.cachedDataRejected, false)
  assert.equal(reused.runInThisContext(), 42)
  assert.equal(vm.runInThisContext('45 - 3'), 42)
  assert.throws(() => vm.runInThisContext('1 +'), SyntaxError)
  assert.throws(() => reused.runInThisContext({ timeout: 0 }), { code: 'ERR_OUT_OF_RANGE' })
  return 'ok'
}

// 模块只有一页内存和 _start。启动后将 42 写入首个字，不导入宿主函数。
async function wasiMemory(require) {
  const assert = require('node:assert/strict')
  const { WASI } = require('node:wasi')
  const wasm = new WebAssembly.Module(Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 4, 1, 96, 0, 0,
    3, 2, 1, 0,
    5, 3, 1, 0, 1,
    7, 19, 2, 6, 109, 101, 109, 111, 114, 121, 2, 0, 6, 95, 115, 116, 97, 114, 116, 0, 0,
    10, 11, 1, 9, 0, 65, 0, 65, 42, 54, 2, 0, 11,
  ))
  for (const method of ['finalizeBindings', 'start']) {
    const host = new WASI({ version: 'preview1', args: ['a', 'b'], returnOnExit: true })
    const instance = new WebAssembly.Instance(wasm)
    const memory = new DataView(instance.exports.memory.buffer)
    assert.equal(host[method](instance), method === 'start' ? 0 : undefined)
    assert.equal(memory.getUint32(0, true), method === 'start' ? 42 : 0)
    assert.equal(host.wasiImport.args_sizes_get(4, 8), 0)
    assert.equal(memory.getUint32(4, true), 2)
    assert.equal(memory.getUint32(8, true), 4)
    assert.throws(() => host[method](instance), { code: 'ERR_WASI_ALREADY_STARTED' })
  }
  return 'ok'
}

function serializationTypes() {
  const types = paths('call', 'serialize deserialize', 'node:v8')
  for (const prefix of ['node:v8.', 'node:v8.Default']) {
    types[prefix + 'Serializer'] = 'constructor'
    types[prefix + 'Deserializer'] = 'constructor'
    Object.assign(types, paths('call', `
      writeHeader writeUint32 writeUint64 writeDouble writeRawBytes transferArrayBuffer writeValue releaseBuffer
    `, prefix + 'Serializer.prototype'))
    Object.assign(types, paths('call', `
      readHeader getWireFormatVersion readUint32 readUint64 readDouble readRawBytes transferArrayBuffer readValue
    `, prefix + 'Deserializer.prototype'))
  }
  return types
}
