const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Readable, Writable, Duplex, PassThrough } = require('node:stream')
const { finished, pipeline } = require('node:stream/promises')
const { text } = require('node:stream/consumers')

for (const type of [Readable, Writable, Duplex]) {
  assert.throws(() => type.fromWeb({}), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => type.toWeb({}), { code: 'ERR_INVALID_ARG_TYPE' })
}
for (const name of ['ReadableStream', 'WritableStream', 'TransformStream', 'Request', 'Response', 'Headers', 'FormData', 'Blob', 'File', 'Buffer']) {
  assert.equal(globalThis[name].name, name)
}
for (const value of [new Headers(), new Response(), new Request('https://example.org')]) {
  assert.equal(Object.prototype.toString.call(value), '[object ' + value.constructor.name + ']')
}
assert.throws(() => Readable.fromWeb(new ReadableStream(), { encoding: 'broken' }), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => Readable.fromWeb(new ReadableStream(), { objectMode: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => Writable.fromWeb(new WritableStream(), { decodeStrings: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => Readable.toWeb(Readable.from([]), { type: 'object' }), { code: 'ERR_INVALID_ARG_VALUE' })

const body = new Response('你好').body
const input = Readable.fromWeb(body, { highWaterMark: 3 })
assert.equal(input.constructor.name, 'Readable')
assert.equal(input.readableHighWaterMark, 3)
assert.equal(input.readableObjectMode, false)
assert.equal(body.locked, true)
assert.throws(() => Readable.fromWeb(body), { code: 'ERR_INVALID_STATE' })
let delivered = ''
for await (const chunk of input) {
  assert.equal(Buffer.isBuffer(chunk), true)
  delivered += chunk.toString()
}
assert.equal(delivered, '你好')
assert.equal(body.locked, true)

const inputBytes = Buffer.from('汉字')
const readable = new ReadableStream({
  start(controller) {
    controller.enqueue(inputBytes.subarray(0, 2))
    controller.enqueue(inputBytes.subarray(2))
    controller.close()
  },
})
let decoded = ''
for await (const chunk of Readable.fromWeb(readable, { encoding: 'utf8' })) {
  assert.equal(typeof chunk, 'string')
  decoded += chunk
}
assert.equal(decoded, '汉字')
const fromBytes = Readable.toWeb(Readable.from([inputBytes], { objectMode: false }))
const bytes = await fromBytes.getReader().read()
assert.equal(bytes.value.constructor.name, 'Uint8Array')
assert.equal(Buffer.isBuffer(bytes.value), false)
assert.equal(new TextDecoder().decode(bytes.value), '汉字')
const byob = Readable.toWeb(Readable.from([inputBytes], { objectMode: false }), { type: 'bytes' })
const byobReader = byob.getReader({ mode: 'byob' })
assert.equal(new TextDecoder().decode((await byobReader.read(new Uint8Array(10))).value), '汉字')
assert.equal((await byobReader.read(new Uint8Array(1))).done, true)
assert.equal(inputBytes.toString(), '汉字')
const record = { id: 42 }
const inObjects = Readable.toWeb(Readable.from([record]))
for await (const value of Readable.fromWeb(inObjects, { objectMode: true })) assert.equal(value, record)

for (const options of [{}, { decodeStrings: false }, { objectMode: true }]) {
  const parts = []
  const target = new WritableStream({
    write(value) { parts.push(value) },
    close() { parts.push('closed') },
  })
  const writer = Writable.fromWeb(target, options)
  assert.equal(writer.constructor.name, 'Writable')
  assert.equal(target.locked, true)
  assert.throws(() => Writable.fromWeb(target), { code: 'ERR_INVALID_STATE' })
  const end = finished(writer)
  writer.cork()
  writer.write('Pi')
  writer.write(Uint8Array.of(52, 50))
  writer.uncork()
  writer.end()
  await end
  assert.equal(parts[0].toString(), 'Pi')
  assert.equal(Buffer.isBuffer(parts[0]), !options.objectMode && options.decodeStrings !== false)
  assert.equal(Buffer.isBuffer(parts[1]), !options.objectMode)
  assert.equal(parts[2], 'closed')
}

// 写入命中高水位时，Web 侧要等待 Node 读者释放缓冲区。
const writes = []
const sink = new Writable({
  highWaterMark: 1,
  write(chunk, encoding, done) {
    setTimeout(() => {
      writes.push(chunk.toString())
      done()
    }, 5)
  },
})
const out = Writable.toWeb(sink).getWriter()
const pending = out.write(Uint8Array.of(65))
assert.deepEqual(writes, [])
await pending
assert.deepEqual(writes, ['A'])
await out.write(Uint8Array.of(66).buffer)
await out.close()
assert.deepEqual(writes, ['A', 'B'])
assert.equal(sink.writableFinished, true)

const transform = new TransformStream({
  transform(chunk, controller) { controller.enqueue(chunk) },
})
const duplex = Duplex.fromWeb(transform)
assert.equal(duplex.constructor.name, 'Duplex')
assert.equal(duplex.allowHalfOpen, false)
assert.equal(transform.readable.locked, true)
assert.equal(transform.writable.locked, true)
const output = text(duplex)
duplex.end('hello')
assert.equal(await output, 'hello')
const pair = Duplex.toWeb(new PassThrough())
const piped = Readable.fromWeb(pair.readable)
const read = text(piped)
await pipeline(Readable.from(['hello', ' world']), Writable.fromWeb(pair.writable))
assert.equal(await read, 'hello world')

let reason
const interrupted = Readable.fromWeb(new ReadableStream({ cancel(value) { reason = value } }))
const closed = once(interrupted, 'close')
interrupted.destroy()
await closed
assert.equal(reason, null)
const failure = new Error('failed write')
const broken = Writable.fromWeb(new WritableStream({ write() { throw failure } }))
const rejected = finished(broken)
broken.end('data')
await assert.rejects(rejected, error => error === failure)
'ok'
