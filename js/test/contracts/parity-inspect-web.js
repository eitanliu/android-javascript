const assert = require('node:assert/strict')
const { inspect, TextEncoder, TextDecoder } = require('node:util')
const { Blob, File } = require('node:buffer')

// 格式化时只展示公开元数据，不需要读取 Blob 内容，也不会清空解码中的字节。
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const blob = new Blob(['hello'], { type: 'text/plain' })
const file = new File([blob], 'a.txt', { type: 'text/plain', lastModified: 123 })
decoder.decode(Uint8Array.of(0xc3), { stream: true })
assert.equal(inspect(encoder), "{ encoding: 'utf-8' }")
assert.equal(inspect(decoder), "TextDecoder { encoding: 'utf-8', fatal: true, ignoreBOM: true }")
assert.equal(decoder.decode(Uint8Array.of(0xa9)), 'é')
assert.equal(inspect(blob), "Blob { size: 5, type: 'text/plain' }")
assert.equal(inspect(file), "File { size: 5, type: 'text/plain', name: 'a.txt', lastModified: 123 }")
for (const value of [encoder, decoder, blob, file]) {
  const proto = Object.getPrototypeOf(value)
  const method = Object.getOwnPropertyDescriptor(proto, inspect.custom)
  assert.ok(method.configurable && method.writable && !method.enumerable)
  assert.equal(method.value.length, 2)
  assert.equal(method.value.call(value, -1, {}), value)
  assert.equal(inspect({ value }, { depth: 0 }), '{ value: [' + value.constructor.name + '] }')
}
for (const value of [encoder, decoder]) {
  assert.throws(() => value[inspect.custom].call({}, 1, {}), { code: 'ERR_INVALID_THIS' })
}
assert.equal(inspect(blob, { depth: 0 }), 'Blob [Object]')
assert.equal(inspect(file, { depth: 0 }), 'File [Object]')
'ok'
