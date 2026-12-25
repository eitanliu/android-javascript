const assert = require('node:assert/strict')
const { Blob, File } = require('node:buffer')
assert.equal(Blob, globalThis.Blob)
assert.equal(File, globalThis.File)
assert.deepEqual(Object.keys(Blob.prototype), ['type', 'size', 'slice', 'arrayBuffer', 'text', 'bytes', 'stream', 'textStream'])
assert.deepEqual(Object.keys(File.prototype), ['name', 'lastModified'])
assert.throws(() => new File([]), { code: 'ERR_MISSING_ARGS' })
for (const invalid of ['abc', null, 100, {}, [Symbol('a')]]) {
  assert.throws(() => new Blob(invalid), { code: 'ERR_INVALID_ARG_TYPE' })
}
assert.throws(() => new Blob([], 'text'), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => new Blob([], { endings: 'other' }), { code: 'ERR_INVALID_ARG_VALUE' })
assert.equal(new Blob([], { type: 'x/\u0000' }).type, '')
assert.equal(new Blob([], { type: null }).type, 'null')
assert.equal(new File([], 'a', { lastModified: null }).lastModified, 0)
assert.equal(new File([], 'a', { lastModified: 'invalid' }).lastModified, 0)
assert.equal(new File([], '\uD800.txt', null).name, '\uFFFD.txt')

// 文件只复制视图覆盖的字节。换行转换只对字符串生效，切片和返回的字节数组不互相影响。
const raw = Uint8Array.of(88, 0, 255, 13, 10, 99)
const mixed = new Set(['a\rb\r\nc', new DataView(raw.buffer, 1, 4), new Blob(['末尾'])])
const file = new File(mixed, '中文.txt', { type: 'TEXT/PLAIN', endings: 'native', lastModified: '42.5' })
raw.fill(0)
const expected = Buffer.concat([Buffer.from('a\nb\nc'), Buffer.of(0, 255, 13, 10), Buffer.from('末尾')])
assert.equal(file.size, expected.length)
assert.equal(file.lastModified, 42.5)
assert.equal(file.type, 'text/plain')
const part = file.slice(-6, undefined, 'TEXT/PLAIN')
assert.equal(part instanceof File, false)
assert.equal(part.type, 'text/plain')
assert.equal(await part.text(), '末尾')
assert.equal(file.slice(5, 1).size, 0)
const sample = new Blob(['abc'])
assert.equal(await sample.slice(-1.9).text(), 'bc')
assert.equal(await sample.slice(0.5, 1.5).text(), 'ab')
assert.equal(await sample.slice(1, -1.5).text(), '')
assert.throws(() => sample.slice(1n), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => sample.slice(Symbol()), { code: 'ERR_INVALID_ARG_TYPE' })
new Uint8Array(await file.arrayBuffer()).fill(0)
;(await file.bytes()).fill(0)
assert.deepEqual(Buffer.from(await file.bytes()), expected)

// 同一消息内的重复引用应保留。文件可复制，不能作为可转移对象交出。
const packet = { file, part, again: file, map: new Map([[file, part]]) }
const { port1, port2 } = new MessageChannel()
try {
  const received = new Promise(resolve => port2.once('message', resolve))
  port1.postMessage(packet)
  for (const copy of [structuredClone(packet), await received]) {
    assert.ok(copy.file instanceof File && copy.part instanceof Blob)
    assert.notEqual(copy.file, file)
    assert.equal(copy.file, copy.again)
    assert.equal(copy.map.get(copy.file), copy.part)
    assert.equal(copy.file.name, file.name)
    assert.equal(copy.file.lastModified, file.lastModified)
    assert.equal(copy.file.type, file.type)
    assert.deepEqual(Buffer.from(await copy.file.bytes()), expected)
    assert.equal(await copy.part.text(), '末尾')
  }
} finally {
  port1.close()
  port2.close()
}
for (const value of [file, part]) {
  assert.throws(() => structuredClone(value, { transfer: [value] }), { name: 'DataCloneError', code: 25 })
}
'ok'
