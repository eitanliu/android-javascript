const assert = require('node:assert/strict')
const { inspect } = require('node:util')
const web = require('node:stream/web')
const compact = value => inspect(value, { compact: true, breakLength: Infinity })

// 每个公开类型共用模块和全局构造器，定制检查方法不出现在可枚举属性中。
const constructors = Object.entries(web).filter(([name]) => name !== 'ReadableStreamTee')
assert.equal(constructors.length, 17)
for (const [name, Type] of constructors) {
  assert.equal(Type, globalThis[name])
  const property = Object.getOwnPropertyDescriptor(Type.prototype, inspect.custom)
  assert.ok(property.configurable && property.writable && !property.enumerable)
  assert.equal(property.value.name, '[nodejs.util.inspect.custom]')
  assert.equal(property.value.length, 2)
}

// 观察不会取走待交付的块或改变排队中的读取数量。
let input
const source = new ReadableStream({ start(controller) { input = controller } })
assert.equal(inspect(input), 'ReadableStreamDefaultController {}')
assert.equal(inspect(source), "ReadableStream { locked: false, state: 'readable', supportsBYOB: false }")
assert.equal(inspect(source, { depth: 0 }), 'ReadableStream [Object]')
assert.equal(source[inspect.custom](-1, {}), undefined)
const reader = source.getReader()
const first = reader.read()
const second = reader.read()
assert.equal(compact(reader), "ReadableStreamDefaultReader { stream: ReadableStream { locked: true, state: 'readable', supportsBYOB: false }, readRequests: 2, close: Promise { <pending> } }")
input.enqueue('first')
assert.match(inspect(reader), /readRequests: 1/)
input.close()
assert.deepEqual(await first, { done: false, value: 'first' })
assert.equal((await second).done, true)
assert.equal(compact(reader), "ReadableStreamDefaultReader { stream: ReadableStream { locked: true, state: 'closed', supportsBYOB: false }, readRequests: 0, close: Promise { undefined } }")
reader.releaseLock()
assert.equal(compact(reader), 'ReadableStreamDefaultReader { stream: undefined, readRequests: 0, close: Promise { <rejected> [TypeError] } }')
const failed = new ReadableStream({ start(controller) { controller.error('stopped') } })
assert.match(inspect(failed.getReader()), /close: Promise \{ <rejected> 'stopped' \}/)

// BYOB 请求随 respond 失效，格式化时保留视图中的实际字节。
let bytes
const binary = new ReadableStream({ type: 'bytes', start(controller) { bytes = controller } })
assert.equal(inspect(bytes), 'ReadableByteStreamController {}')
const byob = binary.getReader({ mode: 'byob' })
const read = byob.read(new Uint8Array(2))
const request = bytes.byobRequest
request.view[0] = 73
assert.equal(compact(request), 'ReadableStreamBYOBRequest { view: Uint8Array(2) [ 73, 0 ], controller: ReadableByteStreamController {} }')
assert.match(compact(byob), /supportsBYOB: true \}, readIntoRequests: 1/)
request.respond(1)
assert.equal(inspect(request), 'ReadableStreamBYOBRequest { view: null, controller: undefined }')
assert.deepEqual((await read).value, Uint8Array.of(73))
bytes.close()
assert.equal(inspect(byob, { depth: 1, breakLength: Infinity }), 'ReadableStreamBYOBReader { stream: undefined, readIntoRequests: 0, close: [Promise] }')

// ready、closed 和 desiredSize 对应实际写入背压。释放锁后不能再查询 writer 的剩余容量。
let output
const gate = Promise.withResolvers()
const sink = new WritableStream({
  start(controller) { output = controller },
  write() { return gate.promise },
})
const writer = sink.getWriter()
assert.equal(inspect(output), "WritableStreamDefaultController { stream: WritableStream { locked: true, state: 'writable' } }")
assert.match(compact(writer), /ready: Promise \{ undefined \}, desiredSize: 1/)
const write = writer.write('chunk')
assert.match(compact(writer), /ready: Promise \{ <pending> \}, desiredSize: 0/)
gate.resolve()
await write
await writer.close()
assert.equal(compact(writer), "WritableStreamDefaultWriter { stream: WritableStream { locked: true, state: 'closed' }, close: Promise { undefined }, ready: Promise { undefined }, desiredSize: 0 }")
writer.releaseLock()
assert.throws(() => inspect(writer), { code: 'ERR_INVALID_STATE' })

// 转换流、队列策略与编解码器均显示当前配置和关联的真实读写端。
let transform
const pair = new TransformStream({ start(controller) { transform = controller } })
assert.equal(compact(transform), 'TransformStreamDefaultController { stream: TransformStream { readable: undefined, writable: undefined, backpressure: true } }')
const receiving = pair.readable.getReader()
const ready = receiving.read()
await new Promise(resolve => setImmediate(resolve))
assert.match(inspect(pair), /backpressure: false/)
const sending = pair.writable.getWriter()
await sending.write('ok')
assert.equal((await ready).value, 'ok')
await sending.close()
for (const Type of [CountQueuingStrategy, ByteLengthQueuingStrategy]) {
  assert.equal(inspect(new Type({ highWaterMark: 7 })), Type.name + ' { highWaterMark: 7 }')
}
const encoding = new TextEncoderStream()
const decoding = new TextDecoderStream('utf-8', { fatal: true, ignoreBOM: true })
assert.match(compact(encoding), /^TextEncoderStream \{ encoding: 'utf-8',/)
assert.match(compact(decoding), /^TextDecoderStream \{ encoding: 'utf-8', fatal: true, ignoreBOM: true,/)
for (const codec of [encoding, decoding]) {
  assert.throws(() => codec[inspect.custom].call(null, 2, {}), { code: 'ERR_INVALID_THIS' })
  Object.defineProperty(codec, 'encoding', { value: 'shadow' })
  assert.match(compact(codec), /encoding: 'utf-8'/)
}
for (const codec of [encoding, decoding, new CompressionStream('gzip'), new DecompressionStream('gzip')]) {
  const lock = codec.readable.getReader()
  assert.ok(compact(codec).endsWith('readable: ' + inspect(codec.readable) + ', writable: ' + inspect(codec.writable) + ' }'))
  lock.releaseLock()
}
'ok'
