// 只构造会话内对象。data: 地址用于核对公开字段，不调用 fetch。
async function collection(require, Type, methods) {
  const assert = require('node:assert/strict')
  const { inspect } = require('node:util')
  const fields = new Type()
  const headers = Type === Headers
  const name = headers ? 'Headers' : 'FormData'
  assert.equal(fields[Symbol.toStringTag], name)
  for (const key of [...methods, Symbol.iterator]) {
    assert.throws(() => Type.prototype[key].call({}), { name: 'TypeError', code: 'ERR_INVALID_THIS' })
  }
  assert.throws(() => Type.prototype[inspect.custom].call({}, 2, { colors: false }),
    error => error instanceof TypeError && error.code === undefined)
  assert.throws(() => fields.append('name'), {
    message: name + '.append: 2 arguments required, but only 1 found.',
  })
  const iterator = fields.entries()
  assert.equal(iterator[Symbol.toStringTag], name + ' Iterator')
  assert.throws(() => iterator.next.call({}), TypeError)
  assert.deepEqual(iterator.next(), { value: undefined, done: true })
  fields.append('key', 'first')
  const first = iterator.next()
  assert.deepEqual(first, { value: ['key', 'first'], done: false })
  first.value[1] = 'mutated'
  assert.equal(fields.get('key'), 'first')
  fields.append('key', 2)
  if (headers) {
    assert.equal(fields.get('KEY'), 'first, 2')
    fields.append('Set-Cookie', 'a=1')
    fields.append('set-cookie', 'b=2')
    const cookies = fields.getSetCookie()
    assert.deepEqual(cookies, ['a=1', 'b=2'])
    cookies.pop()
    assert.equal(fields.getSetCookie().length, 2)
    assert.throws(() => fields.set('bad name', 'value'), TypeError)
    assert.throws(() => fields.append('x', 'a\nb'), TypeError)
  } else {
    assert.equal(fields.has('KEY'), false)
    const values = fields.getAll('key')
    assert.deepEqual(values, ['first', '2'])
    values.pop()
    assert.equal(fields.getAll('key').length, 2)
    assert.throws(() => fields.set('key', 'text', 'name'), TypeError)
    fields.append('file', new Blob(['字段'], { type: 'text/plain' }), 'test.txt')
    const file = fields.get('file')
    assert.ok(file instanceof File)
    assert.equal(file.name, 'test.txt')
    assert.equal(await file.text(), '字段')
    fields.delete('file')
    fields.append('key', 'third')
  }
  fields.set('key', 'last')
  fields.set('extra', 'test')
  const expected = headers
    ? [['extra', 'test'], ['key', 'last'], ['set-cookie', 'a=1'], ['set-cookie', 'b=2']]
    : [['key', 'last'], ['extra', 'test']]
  assert.deepEqual([...fields.entries()], expected)
  assert.deepEqual([...fields[Symbol.iterator]()], expected)
  assert.deepEqual([...fields.keys()], expected.map(pair => pair[0]))
  assert.deepEqual([...fields.values()], expected.map(pair => pair[1]))
  const seen = []
  fields.forEach(function(value, key, owner) {
    assert.equal(owner, fields)
    assert.equal(this, seen)
    this.push([key, value])
  }, seen)
  assert.deepEqual(seen, expected)
  assert.equal(fields.has('extra'), true)
  fields.delete('extra')
  if (headers) fields.delete('Set-Cookie')
  fields.forEach(function() {
    'use strict'
    assert.equal(this, globalThis)
  })
  assert.equal(fields.get('extra'), null)
  assert.equal(fields[inspect.custom](2, { colors: false }, inspect), name + " { key: 'last' }")
  return 'ok'
}

async function message(require, Type, getters) {
  const assert = require('node:assert/strict')
  const { inspect } = require('node:util')
  const request = Type === Request
  const invalid = { name: 'TypeError', code: 'ERR_INVALID_THIS' }
  const wrong = request ? new Response() : new Request('data:,other')
  for (const key of getters) assert.throws(() => Reflect.get(Type.prototype, key, wrong), invalid)
  assert.throws(() => Type.prototype.clone.call(wrong), invalid)
  for (const key of ['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text']) {
    await assert.rejects(Type.prototype[key].call(wrong), invalid)
  }
  const make = body => request ? new Request('data:,form', { method: 'POST', body }) : new Response(body)
  const empty = make(null)
  assert.equal(empty.body, null)
  assert.equal(await empty.text(), '')
  assert.equal((await empty.bytes()).byteLength, 0)
  await assert.rejects(empty.json(), SyntaxError)
  await assert.rejects(empty.formData(), {
    name: 'TypeError',
    message: 'Content-Type was not one of "multipart/form-data" or "application/x-www-form-urlencoded".',
  })
  assert.equal(empty.bodyUsed, false)
  const form = make(new URLSearchParams('k=a&k=b+c'))
  assert.deepEqual((await form.formData()).getAll('k'), ['a', 'b c'])
  assert.equal(form.bodyUsed, true)
  const data = { text: '测试' }
  const text = JSON.stringify(data)
  const bytes = new TextEncoder().encode(text)
  let original
  let controller
  if (request) {
    controller = new AbortController()
    original = new Request('data:,resource', {
      method: 'post', body: text, headers: { 'content-type': 'application/json' },
      signal: controller.signal, mode: 'same-origin', referrer: 'data:,ref', referrerPolicy: 'origin',
      redirect: 'manual', credentials: 'omit', cache: 'reload', integrity: 'meta', keepalive: true,
    })
    assert.equal(original[Symbol.toStringTag], 'Request')
    assert.equal(original.attribute, undefined)
    assert.deepEqual(Object.getOwnPropertyDescriptor(Type.prototype, 'attribute'), {
      value: undefined, enumerable: true, configurable: false, writable: false,
    })
    assert.equal(original.method, 'POST')
    assert.equal(original.url, 'data:,resource')
    assert.equal(original.destination, '')
    assert.equal(original.duplex, 'half')
    assert.equal(original.mode, 'same-origin')
    assert.equal(original.referrer, 'data:,ref')
    assert.equal(original.referrerPolicy, 'origin')
    assert.equal(original.redirect, 'manual')
    assert.equal(original.credentials, 'omit')
    assert.equal(original.cache, 'reload')
    assert.equal(original.integrity, 'meta')
    assert.equal(original.keepalive, true)
    assert.equal(original.isHistoryNavigation, false)
    assert.equal(original.isReloadNavigation, false)
    assert.match(original[inspect.custom](2, { colors: false }, inspect), /method: 'POST'/)
  } else {
    original = Response.json(data, { status: 201, statusText: 'Created' })
    assert.equal(original[Symbol.toStringTag], 'Response')
    assert.equal(original.ok, true)
    assert.equal(original.status, 201)
    assert.equal(original.statusText, 'Created')
    assert.equal(original.type, 'default')
    assert.equal(original.url, '')
    assert.equal(original.redirected, false)
    assert.match(original[inspect.custom](2, { colors: false }, inspect), /status: 201/)
    const error = Response.error()
    assert.equal(error.type, 'error')
    assert.equal(error.status, 0)
    assert.equal(error.ok, false)
    const redirect = Response.redirect('data:,target', 307)
    assert.equal(redirect.status, 307)
    assert.equal(redirect.redirected, false)
    assert.equal(redirect.headers.get('location'), 'data:,target')
    assert.throws(() => redirect.headers.delete('location'), TypeError)
    assert.throws(() => Response.redirect('data:,target', 200), RangeError)
  }
  assert.equal(original.headers.get('content-type'), 'application/json')
  assert.ok(original.body instanceof ReadableStream)
  const reader = original.body.getReader()
  assert.throws(() => original.clone(), TypeError)
  reader.releaseLock()
  const clone = original.clone()
  clone.headers.set('x-copy', '1')
  assert.equal(original.headers.has('x-copy'), false)
  assert.notEqual(clone.body, original.body)
  assert.deepEqual(await clone.json(), data)
  assert.equal(clone.bodyUsed, true)
  await assert.rejects(clone.text(), TypeError)
  assert.throws(() => clone.clone(), TypeError)
  assert.deepEqual(new Uint8Array(await original.clone().arrayBuffer()), bytes)
  assert.deepEqual(await original.clone().bytes(), bytes)
  const blob = await original.clone().blob()
  assert.equal(blob.type, 'application/json')
  assert.equal(await blob.text(), text)
  assert.equal(original.bodyUsed, false)
  assert.equal(await original.text(), text)
  assert.equal(original.bodyUsed, true)
  if (request) {
    assert.notEqual(clone.signal, original.signal)
    controller.abort('done')
    assert.equal(original.signal.reason, 'done')
    assert.equal(clone.signal.reason, 'done')
  }
  return 'ok'
}

export function globalFetchCases() {
  const fields = ['append', 'delete', 'entries', 'forEach', 'get', 'has', 'keys', 'set', 'values']
  const body = ['arrayBuffer', 'blob', 'bytes', 'clone', 'formData', 'json', 'text']
  const common = ['body', 'bodyUsed', 'headers', 'url']
  function test(name, run, methods, getters = []) {
    const prefix = 'global.' + name + '.prototype'
    const types = {
      [prefix + '[Symbol.toStringTag]']: 'value',
      [prefix + '[Symbol.for("nodejs.util.inspect.custom")]']: 'call',
    }
    for (const key of methods) types[prefix + '.' + key] = 'call'
    for (const key of getters) types[prefix + '.' + key] = 'getter'
    if (run === collection) types[prefix + '[Symbol.iterator]'] = 'call'
    if (name === 'Request') types[prefix + '.attribute'] = 'value'
    if (name === 'Response') {
      for (const key of ['error', 'json', 'redirect']) types['global.Response.' + key] = 'call'
    }
    const keys = JSON.stringify(run === collection ? methods : getters)
    const id = 'behavior/global-fetch-' + name.toLowerCase()
    return {
      id,
      filename: id + '.cjs',
      mode: 'default',
      category: 'behavior',
      modules: ['global'],
      apis: Object.keys(types),
      globalVerificationTypes: types,
      source: 'return await (' + run.toString() + ')(require, ' + name + ', ' + keys + ')',
    }
  }
  return [
    test('Headers', collection, [...fields, 'getSetCookie']),
    test('FormData', collection, [...fields, 'getAll']),
    test('Request', message, body, [
      ...common, 'cache', 'credentials', 'destination', 'duplex', 'integrity', 'isHistoryNavigation',
      'isReloadNavigation', 'keepalive', 'method', 'mode', 'redirect', 'referrer', 'referrerPolicy', 'signal',
    ]),
    test('Response', message, body, [...common, 'ok', 'redirected', 'status', 'statusText', 'type']),
  ]
}
