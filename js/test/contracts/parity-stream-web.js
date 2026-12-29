const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Readable, Writable, Duplex, PassThrough } = require('node:stream')
const { finished, pipeline } = require('node:stream/promises')
const { text } = require('node:stream/consumers')
const web = require('node:stream/web')
const { ReadableStreamTee } = web

// 核对 stream/web 导出和全局对象的关系，分流函数只从模块提供。
const globals = [
  'ByteLengthQueuingStrategy', 'CountQueuingStrategy', 'CompressionStream', 'DecompressionStream',
  'ReadableByteStreamController', 'ReadableStream', 'ReadableStreamBYOBReader', 'ReadableStreamBYOBRequest',
  'ReadableStreamDefaultController', 'ReadableStreamDefaultReader', 'TextDecoderStream', 'TextEncoderStream',
  'TransformStream', 'TransformStreamDefaultController', 'WritableStream', 'WritableStreamDefaultController',
  'WritableStreamDefaultWriter',
]
assert.deepEqual(Object.keys(web).sort(), [...globals, 'ReadableStreamTee'].sort())
for (const key of globals) {
  assert.equal(typeof web[key], 'function')
  assert.equal(web[key], globalThis[key])
}

// 模块专有的分流函数可以单独克隆第二支，默认保留对象身份；字节流的两支都支持 BYOB。
assert.equal(ReadableStreamTee.name, 'ReadableStreamTee')
assert.equal(globalThis.ReadableStreamTee, undefined)
assert.throws(() => ReadableStreamTee({}), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => ReadableStreamTee(new ReadableStream(), 1), { code: 'ERR_INVALID_ARG_TYPE' })
for (const clone of [true, false]) {
  const value = { nested: { n: 1 } }
  const source = ReadableStream.from([value, 'last'])
  const [left, right] = ReadableStreamTee(source, clone).map(branch => branch.getReader())
  assert.throws(() => ReadableStreamTee(source), { code: 'ERR_INVALID_STATE' })
  const first = (await left.read()).value
  assert.equal(first, value)
  first.nested.n = 42
  const second = (await right.read()).value
  assert.equal(first === second, !clone)
  assert.equal(second.nested.n, clone ? 1 : 42)
  for (const reader of [left, right]) {
    assert.equal((await reader.read()).value, 'last')
    assert.equal((await reader.read()).done, true)
  }
  const branches = ReadableStreamTee(new Blob(['ok']).stream(), clone)
  for (const branch of branches) {
    const byob = branch.getReader({ mode: 'byob' })
    assert.equal(new TextDecoder().decode((await byob.read(new Uint8Array(4))).value), 'ok')
  }
  let reason
  const [a, b] = ReadableStreamTee(new ReadableStream({ cancel(value) { reason = value } }), clone)
  const pending = b.cancel('second')
  assert.equal(reason, undefined)
  await Promise.all([a.cancel('first'), pending])
  assert.deepEqual(reason, ['first', 'second'])
}

// 逐字节解码多字节文本，验证跨块 BOM、代理对、无效数据和最终刷新。
assert.deepEqual(Object.keys(TextEncoderStream.prototype), ['encoding', 'readable', 'writable'])
assert.deepEqual(Object.keys(TextDecoderStream.prototype), ['encoding', 'fatal', 'ignoreBOM', 'readable', 'writable'])
for (const [encoding, hex, expected] of [
  ['utf-8', 'efbbbfe4bda0e5a5bd', '你好'], ['utf-16be', 'feff4e2d6587', '中文'],
  ['gbk', 'c4e3bac3', '你好'], ['gb18030', 'd6d0cec4', '中文'], ['big5', 'a4a4a4e5', '中文'],
  ['shift_jis', '82a082a2', 'あい'], ['euc-kr', 'bec8b3e7', '안녕'],
]) {
  const data = Buffer.from(hex, 'hex')
  const decoder = new TextDecoderStream(encoding, { fatal: true })
  assert.equal(decoder.encoding, encoding)
  assert.equal(decoder.fatal, true)
  assert.equal(decoder.ignoreBOM, false)
  assert.equal(new TextDecoder(encoding, null).decode(data), expected)
  const pieces = Array.from(data, byte => Uint8Array.of(byte))
  assert.equal(await text(ReadableStream.from(pieces).pipeThrough(decoder)), expected)
}
const strings = ReadableStream.from(['\ud83e', '', '\uddd0', '\ud83e'])
assert.equal(await text(strings.pipeThrough(new TextEncoderStream())), '🧐�')
const strict = new TextDecoderStream('utf-8', { fatal: true })
const lastByte = ReadableStream.from([Uint8Array.of(228)]).pipeThrough(strict)
await assert.rejects(text(lastByte), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' })
const invalid = ReadableStream.from(['not bytes']).pipeThrough(new TextDecoderStream())
await assert.rejects(text(invalid), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => new TextDecoderStream('unknown'), { code: 'ERR_ENCODING_NOT_SUPPORTED' })
assert.throws(() => new TextDecoder('utf8', 1), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => new TextEncoder().encodeInto(123, new Uint8Array(3)), { code: 'ERR_INVALID_ARG_TYPE' })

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

// 取消会同步撤销转换算法。此时已解除背压的写入完成但不再转换，关闭原因仍由取消回调决定。
for (const rejectCancel of [false, true]) {
  const stopped = new Error('cancelled')
  const failed = new Error('cancel callback')
  let transforms = 0
  let resume
  const gate = new Promise(resolve => { resume = resolve })
  const pair = new TransformStream({
    transform(chunk, controller) {
      transforms++
      controller.enqueue(chunk)
    },
    async cancel(reason) {
      assert.equal(reason, stopped)
      await gate
      if (rejectCancel) throw failed
    },
  })
  const reader = pair.readable.getReader()
  const writer = pair.writable.getWriter()
  await writer.ready
  await new Promise(resolve => setImmediate(resolve))
  const read = reader.read()
  const cancellation = reader.cancel(stopped)
  const late = writer.write('late')
  const settled = Promise.allSettled([read, cancellation, late, writer.closed])
  resume()
  const [item, cancel, write, closed] = await settled
  assert.deepEqual(item, { status: 'fulfilled', value: { done: true, value: undefined } })
  assert.equal(cancel.status, rejectCancel ? 'rejected' : 'fulfilled')
  if (rejectCancel) assert.equal(cancel.reason, failed)
  assert.deepEqual(write, { status: 'fulfilled', value: undefined })
  assert.equal(closed.status, 'rejected')
  assert.equal(closed.reason, rejectCancel ? failed : stopped)
  assert.equal(transforms, 0)
}

// 写端中止在途转换时，转换本身也可能失败。读写请求、abort 和关闭各自保留原生拒绝原因。
{
  const stopped = new Error('abort')
  const failure = new Error('transform')
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  let cancellations = 0
  const pair = new TransformStream({
    transform() {
      started.resolve()
      return pending.promise
    },
    cancel() {
      cancellations++
    },
  })
  const reader = pair.readable.getReader()
  const writer = pair.writable.getWriter()
  const read = reader.read()
  const write = writer.write('in flight')
  await started.promise
  const abort = writer.abort(stopped)
  const settling = Promise.allSettled([read, write, abort, reader.closed, writer.closed])
  pending.reject(failure)
  const results = await settling
  assert.ok(results.every(item => item.status === 'rejected'))
  assert.equal(results[0].reason, failure)
  assert.equal(results[1].reason, failure)
  assert.ok(results[2].reason instanceof TypeError)
  assert.equal(results[3].reason, failure)
  assert.equal(results[4].reason, stopped)
  assert.equal(cancellations, 0)
}

// 已排队的数据与尚在等待读取的记录具有不同的可枚举键序，字节流的 BYOB 读取另走一条路径。
for (const mode of ['default', 'bytes', 'byob']) {
  let source
  const stream = new ReadableStream({
    type: mode === 'default' ? undefined : 'bytes',
    start(controller) { source = controller },
  })
  const reader = stream.getReader(mode === 'byob' ? { mode } : undefined)
  const read = () => mode === 'byob' ? reader.read(new Uint8Array(4)) : reader.read()
  source.enqueue(Uint8Array.of(1))
  assert.deepEqual(Object.keys(await read()), mode === 'byob' ? ['value', 'done'] : ['done', 'value'])
  const next = read()
  source.enqueue(Uint8Array.of(2))
  assert.deepEqual(Object.keys(await next), ['value', 'done'])
  source.close()
  assert.deepEqual(Object.keys(await read()), ['value', 'done'])
  reader.releaseLock()
}

// 终止后的入队及写入使用各自的状态错误。正在关闭和已关闭的写端也有不同原因。
{
  const invalid = reason => ({ name: 'TypeError', code: 'ERR_INVALID_STATE', message: 'Invalid state: ' + reason })
  let controller
  const pair = new TransformStream({ start(value) { controller = value } })
  const writer = pair.writable.getWriter()
  controller.terminate()
  assert.throws(() => controller.enqueue(1), invalid('Unable to enqueue'))
  await assert.rejects(writer.closed, invalid('TransformStream has been terminated'))
  for (const useWriter of [false, true]) {
    const stream = new WritableStream()
    const sink = useWriter ? stream.getWriter() : stream
    const closing = sink.close()
    await assert.rejects(sink.close(), invalid(useWriter ? 'Failure to close WritableStream' : 'Failure closing WritableStream'))
    await closing
    await assert.rejects(sink.close(), invalid('WritableStream is closed'))
    if (useWriter) await assert.rejects(sink.write('late'), invalid('WritableStream is closed'))
  }
}
'ok'
