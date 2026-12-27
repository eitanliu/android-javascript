const assert = require('node:assert/strict')
const { resolveObjectURL } = require('node:buffer')
const { URL } = require('node:url')
const failure = error => error instanceof TypeError && error.message === 'fetch failed' && error.cause instanceof Error

// 公开函数可作构造调用，仍然返回请求的 Promise。输入转换异常不可同步抛出。
assert.equal(fetch.name, 'fetch')
assert.equal(fetch.length, 1)
assert.equal(Object.getPrototypeOf(fetch), Function.prototype)
assert.equal(Symbol.toStringTag in fetch, false)
assert.equal(fetch.prototype.constructor, fetch)
const pending = new fetch('data:,constructed')
assert.ok(pending instanceof Promise)
assert.equal(await (await pending).text(), 'constructed')
const invalid = fetch('invalid')
assert.ok(invalid instanceof Promise)
await assert.rejects(invalid, TypeError)

// 内嵌数据直接还原百分号编码的字节，不能用表单解码或先当作 UTF-8 文本。
for (const [input, mime, hex] of [
  ['data:,', 'text/plain;charset=US-ASCII', ''],
  ['data:,a+b?x=y#ignore', 'text/plain;charset=US-ASCII', '612b623f783d79'],
  ['data:,你好%21', 'text/plain;charset=US-ASCII', 'e4bda0e5a5bd21'],
  ['data:;charset=utf-8,%ff%00%zz', 'text/plain;charset=utf-8', 'ff00257a7a'],
  ['data:Application/OCTET-STREAM;BASE64,AP8%3D', 'application/octet-stream', '00ff'],
  ['data:text/plain;a=b; Base64,QU%20JD', 'text/plain;a=b', '414243'],
  ['data:;base64,Zg', 'text/plain;charset=US-ASCII', '66'],
]) {
  const response = await fetch(new Request(input))
  assert.equal(response.status, 200)
  assert.equal(response.statusText, 'OK')
  assert.equal(response.type, 'basic')
  assert.equal(response.url, new URL(input).href.split('#')[0])
  assert.deepEqual([...response.headers], [['content-type', mime]])
  assert.throws(() => response.headers.set('x', '1'), TypeError)
  const copy = response.clone()
  assert.equal(Buffer.from(await response.bytes()).toString('hex'), hex)
  assert.equal(Buffer.from(await copy.arrayBuffer()).toString('hex'), hex)
}
assert.equal((await fetch('data:,hello', { method: 'HEAD' })).body, null)
for (const url of ['data:invalid', 'data:;base64,---', 'data:;base64,Zg=', 'data:;base64,AA=AAA']) {
  await assert.rejects(fetch(url), failure)
}
const reason = new Error('stop')
await assert.rejects(fetch('data:,test', { signal: AbortSignal.abort(reason) }), error => error === reason)

// 对象 URL 以字节为单位切片。查询对象返回普通 Blob，撤销后已分发的引用和响应仍然可用。
assert.throws(() => URL.createObjectURL({}), { code: 'ERR_INVALID_ARG_TYPE' })
const file = new File(['0123456789'], 'sample.txt', { type: 'text/plain', lastModified: 1 })
const url = URL.createObjectURL(file)
assert.match(url, /^blob:nodedata:/)
const first = resolveObjectURL(url + '#fragment')
assert.equal(first.constructor, Blob)
assert.notEqual(first, resolveObjectURL(new URL(url)))
assert.equal(first.type, file.type)
assert.equal(resolveObjectURL('invalid'), undefined)
try {
  for (const [range, expected, contentRange] of [
    ['bytes=2-5', '2345', 'bytes 2-5/10'],
    ['bytes=-3', '789', 'bytes 7-9/10'],
    ['bytes= 7 - 99', '789', 'bytes 7-9/10'],
    ['bytes=0-', '0123456789', 'bytes 0-9/10'],
  ]) {
    const response = await fetch(url, { headers: { Range: range } })
    assert.equal(response.status, 206)
    assert.equal(response.statusText, 'Partial Content')
    assert.equal(response.headers.get('content-type'), 'text/plain')
    assert.equal(response.headers.get('content-range'), contentRange)
    assert.equal(response.headers.get('content-length'), String(expected.length))
    assert.equal(await response.text(), expected)
  }
  for (const range of ['bytes=1-', 'bytes=4-2', 'bytes=0-1,3-5', 'bytes=10-12', 'bytes=-']) {
    await assert.rejects(fetch(url, { headers: { Range: range } }), failure)
  }
  await assert.rejects(fetch(url, { method: 'POST' }), failure)
  await assert.rejects(fetch(url + '?bad'), failure)
  const full = await fetch(url + '#fragment')
  assert.equal(full.url, url)
  assert.equal(full.status, 200)
  assert.equal(full.headers.get('content-length'), '10')
  assert.equal(URL.revokeObjectURL(url + '#fragment'), undefined)
  assert.equal(resolveObjectURL(url), undefined)
  await assert.rejects(fetch(url), failure)
  assert.equal(await first.text(), '0123456789')
  assert.equal(await full.text(), '0123456789')
} finally {
  URL.revokeObjectURL(url)
}
'ok'
