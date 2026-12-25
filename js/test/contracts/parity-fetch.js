const assert = require('node:assert/strict')
const { Readable } = require('node:stream')
const form = new FormData()
assert.equal(Object.prototype.toString.call(form), '[object FormData]')
assert.throws(() => new FormData({}), TypeError)
assert.throws(() => form.append('missing'), TypeError)
assert.throws(() => form.append('string', 'value', 'file'), TypeError)
form.append('name', 'a')
form.append('text', '你好\nPi')
form.append('name', 'b')
assert.deepEqual(form.getAll('name'), ['a', 'b'])
form.set('name', 'c')
assert.deepEqual([...form.keys()], ['name', 'text'])
assert.equal(form.get('missing'), null)
const file = new File([Uint8Array.of(0, 255, 42)], 'a.bin', { type: 'application/octet-stream' })
assert.equal(Object.prototype.toString.call(file), '[object File]')
assert.equal(Object.prototype.toString.call(new Blob([file])), '[object Blob]')
form.append('file', file)
assert.equal(form.get('file'), file)
form.append('file', file, 'b".bin')
form.append('empty', new Blob([]))
assert.equal(form.get('empty').name, 'blob')
const request = new Request('https://example.org/', { method: 'POST', body: form })
form.delete('file')
assert.equal(form.has('file'), false)
assert.match(request.headers.get('content-type'), /^multipart\/form-data; boundary=/)
const copy = request.clone()
const decoded = await request.formData()
assert.equal(decoded.get('name'), 'c')
assert.equal(decoded.get('text'), '你好\r\nPi')
assert.deepEqual(decoded.getAll('file').map(f => f.name), ['a.bin', 'b".bin'])
assert.deepEqual(Array.from(await decoded.get('file').bytes()), [0, 255, 42])
assert.equal(decoded.get('empty').size, 0)
assert.equal(request.bodyUsed, true)
assert.equal(copy.bodyUsed, false)
assert.match(await copy.text(), /filename="b%22.bin"/)
await assert.rejects(request.formData(), TypeError)
const encoded = new Response(new URLSearchParams('x=3&x=4&name=a+b'))
assert.deepEqual([...(await encoded.formData())], [['x', '3'], ['x', '4'], ['name', 'a b']])
await assert.rejects(new Response('abc').formData(), TypeError)
await assert.rejects(new Response('broken', { headers: { 'content-type': 'multipart/form-data; boundary=abc' } }).formData(), TypeError)

// 服务端可直接返回 multipart 正文，扩展文件名优先于回退文件名，Base64 数据按字节还原。
function parseParts(disposition) {
  const body = [
    '--split', 'Content-Disposition: form-data; name=note', 'Content-Transfer-Encoding: base64', '', '5L2g5aW9',
    '--split', 'Content-Disposition: form-data; ' + disposition, 'Content-Type: APPLICATION/OCTET-STREAM',
    'Content-Transfer-Encoding: base64', '', 'AP8N\r\nCg==', '--split--', '',
  ].join('\r\n')
  return new Response(body, { headers: { 'content-type': 'multipart/form-data; boundary="split"' } }).formData()
}
for (const [description, name] of [
  ["name=part; filename=old.txt; filename*=UTF-8''%E4%BD%A0+1.txt", '你+1.txt'],
  ["name=part; filename*=utf-8''a%2522b; filename=old", 'a%22b'],
  ["name=part; filename*=UTF-8'zh'%E4%BD%A0.bin", "h'你.bin"],
  ['filename="two; parts.bin"; name="part"', 'two; parts.bin'],
  ['name=part; filename=raw.bin', 'raw.bin'],
]) {
  const decoded = await parseParts(description)
  assert.equal(decoded.get('note'), '你好')
  const part = decoded.get('part')
  assert.equal(part.name, name)
  assert.equal(part.type, 'application/octet-stream')
  assert.deepEqual([...await part.bytes()], [0, 255, 13, 10])
}
await assert.rejects(parseParts("name=part; filename*=UTF-8''%ZZ"), URIError)
await assert.rejects(parseParts("name=part; filename*=invalid"), TypeError)

// 请求和响应使用最后一个有效类型。带引号的参数可含逗号，重复参数取第一个值。
for (const [contentType, expected] of [
  ['image/png; Name="Photo, One.png"; charset=UTF-8', 'image/png;name="photo, one.png";charset=utf-8'],
  ['image/jpeg, image/png', 'image/png'],
  ['image/png; label=a; LABEL=b', 'image/png;label=a'],
  ['image/png;charset=utf-8, image/png; label=x', 'image/png;label=x;charset=utf-8'],
  ['image/png, invalid, */*', 'image/png'],
  ['bad; invalid', ''],
  ['*/*', ''],
]) {
  const headers = { 'content-type': contentType }
  const body = Uint8Array.of(0, 255, 17)
  for (const value of [new Response(body, { headers }), new Request('https://example.org/', { method: 'POST', body, headers })]) {
    const file = await value.blob()
    assert.equal(file.type, expected)
    assert.deepEqual([...await file.bytes()], [0, 255, 17])
  }
}
const combined = new Response('a=1', { headers: { 'content-type': 'text/plain, application/x-www-form-urlencoded' } })
assert.equal((await combined.formData()).get('a'), '1')

for (const value of [null, '', new Uint8Array(0), new Blob([])]) {
  const response = new Response(value)
  assert.equal(await response.text(), '')
  assert.equal(response.bodyUsed, value !== null)
  assert.equal(response.body === null, value === null)
}
const binary = new Response(Uint8Array.of(5, 6, 7))
const second = binary.clone()
const reader = binary.body.getReader({ mode: 'byob' })
assert.equal(binary.bodyUsed, false)
assert.equal(Readable.isDisturbed(binary.body), false)
assert.throws(() => binary.clone(), TypeError)
const pending = reader.read(new Uint8Array(4))
assert.equal(binary.bodyUsed, true)
assert.equal(Readable.isDisturbed(binary.body), true)
assert.deepEqual(Array.from((await pending).value), [5, 6, 7])
assert.equal((await reader.read(new Uint8Array(4))).done, true)
assert.deepEqual(Array.from(await second.bytes()), [5, 6, 7])
const fresh = new Response('42')
const reading = fresh.body.getReader().read()
assert.equal(fresh.bodyUsed, true)
assert.equal(Readable.isDisturbed(fresh.body), true)
assert.equal(new TextDecoder().decode((await reading).value), '42')
const unlocked = new Response('retry')
const invalid = unlocked.body.getReader({ mode: 'byob' })
await assert.rejects(invalid.read(new Uint8Array()), TypeError)
assert.equal(unlocked.bodyUsed, false)
invalid.releaseLock()
const valid = unlocked.body.getReader()
await assert.rejects(invalid.read(new Uint8Array(1)), TypeError)
assert.equal(unlocked.bodyUsed, false)
assert.equal(new TextDecoder().decode((await valid.read()).value), 'retry')
const source = new ReadableStream({
  start(controller) {
    controller.enqueue(new Uint8Array())
    controller.enqueue(Uint8Array.of(52, 50))
    controller.close()
  },
})
const fromStream = new Response(source)
assert.equal(fromStream.body, source)
assert.equal(await fromStream.text(), '42')
const external = new ReadableStream({
  start(controller) {
    controller.enqueue(Uint8Array.of(7))
    controller.close()
  },
})
const sent = new Request('https://example.org', { method: 'POST', body: external, duplex: 'half' })
assert.equal(sent.body, external)
const direct = new ReadableStreamDefaultReader(external)
assert.equal(sent.bodyUsed, false)
const read = direct.read()
assert.equal(sent.bodyUsed, true)
assert.equal((await read).value[0], 7)
direct.releaseLock()
assert.throws(() => new Response(external), TypeError)
assert.throws(() => new Request(sent), TypeError)
assert.throws(() => new Request(sent.url, { method: 'POST', body: external, duplex: 'half' }), TypeError)
const invalidChunk = new Response(ReadableStream.from(['not bytes']))
await assert.rejects(invalidChunk.text(), TypeError)
const copied = new Request(new Request('https://example.org', { method: 'POST', body: 'hello' }))
assert.equal(await copied.text(), 'hello')
const byob = new Blob(['中文']).stream().getReader({ mode: 'byob' })
assert.equal(new TextDecoder().decode((await byob.read(new Uint8Array(12))).value), '中文')
assert.equal((await byob.read(new Uint8Array(1))).done, true)
const fromIterable = new Response((async function* () {
  yield new Uint8Array()
  yield '你好'
  yield Uint8Array.of(33)
})())
assert.equal(await fromIterable.text(), '你好!')
const cancelled = new Response('unread')
await cancelled.body.cancel()
assert.equal(cancelled.bodyUsed, true)
await assert.rejects(cancelled.text(), TypeError)
'ok'
