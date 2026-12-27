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
  assert.ok(g.crypto instanceof g.Crypto)
  assert.ok(g.crypto.subtle instanceof g.SubtleCrypto)
  for (const Type of [g.Navigator, g.Crypto, g.CryptoKey, g.SubtleCrypto]) {
    assert.throws(() => new Type(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
  }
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

// 只发送会话内的消息，WebSocket 的协议校验必须在建立连接前执行。
async function globalEvents(require) {
  const assert = require('node:assert/strict')
  const g = globalThis
  const controller = new g.AbortController()
  assert.ok(controller.signal instanceof g.AbortSignal)
  const reason = new g.DOMException('stop', 'AbortError')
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
    port1.postMessage(payload)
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

function paths(type, names, prefix = 'global') {
  return Object.fromEntries(names.trim().split(/\s+/).map(key => [prefix + '.' + key, type]))
}

function review(label, run, verificationTypes) {
  const id = 'behavior/review-' + label
  const apis = Object.keys(verificationTypes)
  const modules = [...new Set(apis.map(api => api.split('.')[0]))]
  return {
    id, filename: id + '.cjs', category: 'behavior', mode: 'default', modules, apis,
    verifiedApis: apis, verificationTypes, source: 'return await (' + run.toString() + ')(require)',
  }
}

export function globalReviewCases() {
  return [
    review('global-session', globalSession, {
      ...paths('value', 'global console process navigator Navigator crypto Crypto SubtleCrypto Buffer'),
      ...paths('error', 'CryptoKey'),
      ...paths('call', 'atob btoa structuredClone queueMicrotask setTimeout clearTimeout setImmediate clearImmediate setInterval clearInterval'),
    }),
    review('global-events', globalEvents, {
      ...paths('constructor', 'AbortController DOMException EventTarget CustomEvent Event MessageEvent CloseEvent MessageChannel BroadcastChannel'),
      ...paths('value', 'AbortSignal MessagePort'),
      ...paths('error', 'WebSocket'),
    }),
    review('global-fetch', globalFetch, {
      ...paths('constructor', 'URLSearchParams URL URLPattern Blob File FormData Headers Request Response'),
      ...paths('call', 'fetch'),
    }),
  ]
}
