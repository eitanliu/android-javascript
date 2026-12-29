const types = ['Readable', 'Writable', 'Duplex', 'Transform', 'PassThrough']
const owners = ['', 'Stream', ...types]
const nameOf = (name, moduleId = 'node:stream') => moduleId + (name ? '.' + name : '')

function sample(name, run, args, entries, modules = ['node:stream']) {
  const id = 'behavior/stream-review-' + name
  const verificationTypes = Object.fromEntries(entries)
  const apis = Object.keys(verificationTypes)
  return {
    id, filename: id + '.cjs', category: 'behavior', modules, apis, verifiedApis: apis, verificationTypes,
    source: 'return await (' + run.toString() + ')(require, ' + JSON.stringify(args) + ')',
  }
}

// 即使继承的是同一个方法，每种接收者也要独立完成监听、分发、一次性监听清理和主动移除。
function listeners(require, [moduleId, names, constructorArgs]) {
  const assert = require('node:assert/strict')
  const streams = require(moduleId)
  for (const name of names) {
    const Type = name ? streams[name] : streams
    const target = new Type(...(constructorArgs[name] ?? []))
    const key = Symbol('sample')
    const trace = []
    const record = id => function (value) {
      assert.equal(this, target)
      trace.push(id + value)
    }
    const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(record)
    assert.equal(target.setMaxListeners(8), target)
    assert.equal(target.getMaxListeners(), 8)
    assert.equal(target.addListener(key, a), target)
    assert.equal(target.on(key, b), target)
    assert.equal(target.prependListener(key, c), target)
    assert.equal(target.once(key, d), target)
    assert.equal(target.prependOnceListener(key, e), target)
    assert.equal(target.eventNames().includes(key), true)
    assert.equal(target.listenerCount(key), 5)
    assert.deepEqual(target.listeners(key), [e, c, a, b, d])
    const raw = target.rawListeners(key)
    assert.equal(raw[0].listener, e)
    assert.equal(raw[4].listener, d)
    assert.equal(target.emit(key, 1), true)
    assert.deepEqual(trace, ['e1', 'c1', 'a1', 'b1', 'd1'])
    assert.equal(target.listenerCount(key), 3)
    assert.equal(target.off(key, a), target)
    assert.equal(target.removeListener(key, b), target)
    assert.equal(target.emit(key, 2), true)
    assert.equal(trace.pop(), 'c2')
    assert.equal(target.removeAllListeners(key), target)
    assert.equal(target.emit(key, 3), false)
    assert.equal(target.eventNames().includes(key), false)
    if (typeof target.destroy === 'function') target.destroy()
    else target.close?.()
  }
  return names.length
}

// 通过相应类本身读取静态入口。Stream 与模块导出的构造器是两个访问路径。
async function emitterStatics(require, [moduleId, names]) {
  const assert = require('node:assert/strict')
  const streams = require(moduleId)
  for (const name of names) {
    const Type = name ? streams[name] : streams
    const bus = new Type.EventEmitter()
    const second = Object.create(Type.EventEmitter.prototype)
    Type.init.call(second)
    assert.equal(second.emit('empty'), false)
    assert.equal(Type.usingDomains, false)
    assert.equal(Type.captureRejections, false)
    assert.equal(Type.defaultMaxListeners, bus.getMaxListeners())
    assert.equal(Type.captureRejectionSymbol, Symbol.for('nodejs.rejection'))
    assert.equal(Type.kMaxEventTargetListeners, require('node:events').kMaxEventTargetListeners)
    assert.equal(Type.kMaxEventTargetListenersWarned, require('node:events').kMaxEventTargetListenersWarned)
    assert.equal(Type.setMaxListeners(5, bus, second), undefined)
    assert.equal(Type.getMaxListeners(bus), 5)
    assert.equal(second.getMaxListeners(), 5)
    const pending = Type.once(bus, 'value')
    bus.emit('value', 11, 12)
    assert.deepEqual(await pending, [11, 12])
    const queue = Type.on(bus, 'lines')
    bus.emit('lines', 'a')
    assert.deepEqual(await queue.next(), { value: ['a'], done: false })
    await queue.return()
    assert.equal(Type.listenerCount(bus, 'lines'), 0)
    const seen = []
    const monitor = error => seen.push(error)
    bus.on(Type.errorMonitor, monitor)
    bus.on('error', monitor)
    assert.deepEqual(Type.getEventListeners(bus, 'error'), [monitor])
    const error = new Error('sample')
    bus.emit('error', error)
    assert.deepEqual(seen, [error, error])
    const controller = new AbortController()
    const subscription = Type.addAbortListener(controller.signal, () => seen.push('abort'))
    controller.abort()
    controller.abort()
    subscription[Symbol.dispose]()
    assert.deepEqual(seen.slice(2), ['abort'])
    const resource = new Type.EventEmitterAsyncResource({ name: 'sample' })
    resource.once('work', value => seen.push(value))
    resource.emit('work', 'done')
    resource.emitDestroy()
    assert.equal(seen.pop(), 'done')
  }
  return names.length
}

// 每条构造器别名均用于一次真实的字节传输，不通过比较函数标识替代调用。
async function constructorAliases(require, [moduleId, names]) {
  const assert = require('node:assert/strict')
  const streams = require(moduleId)
  for (const name of names) {
    const Type = name ? streams[name] : streams
    const sink = []
    const input = new Type.Readable({ read() { this.push('abc'); this.push(null) } })
    const copy = new Type.PassThrough()
    const upper = new Type.Transform({ transform(chunk, encoding, done) { done(null, chunk.toString().toUpperCase()) } })
    const both = new Type.Duplex({
      read() {},
      write(chunk, encoding, done) { this.push(chunk); done() },
      final(done) { this.push(null); done() },
    })
    const output = new Type.Writable({ write(chunk, encoding, done) { sink.push(chunk.toString()); done() } })
    const completed = new Promise((resolve, reject) => {
      const last = Type.pipeline(input, copy, upper, both, output, error => error ? reject(error) : resolve())
      assert.equal(last, output)
    })
    await completed
    assert.deepEqual(sink, ['ABC'])
    const inputs = [new Type.Stream()]
    // 模块本身与 .Stream 指向相同构造器，两个公开路径各自创建接收者并实际传输。
    if (moduleId === 'node:stream' && !name) inputs.push(new streams())
    for (const legacy of inputs) {
      const legacyOutput = new Type.PassThrough()
      assert.equal(legacy.pipe(legacyOutput), legacyOutput)
      legacy.emit('data', Buffer.from('line'))
      assert.equal(legacyOutput.read().toString(), 'line')
      legacy.emit('end')
      assert.equal(legacyOutput.writableEnded, true)
      legacyOutput.destroy()
    }
  }
  return names.length
}

function paths(names, members, type = 'call', prefix = '.', moduleId) {
  return names.flatMap(name => members.split(' ').map(key => [nameOf(name, moduleId) + prefix + key, type]))
}

export function streamAliasCases(moduleId, names, constructorArgs = {}) {
  const base = moduleId === 'node:stream'
  const emitters = base ? [...names, 'EventEmitter'] : names
  const batch = (id, run, names, entries) => sample((base ? '' : moduleId.slice(5) + '-') + id, run,
    id === 'listeners' ? [moduleId, names, constructorArgs] : [moduleId, names], entries, [moduleId])
  const shared = (keys, kind, prefix) => paths(emitters, keys, kind, prefix, moduleId)
  return [
    batch('listeners', listeners, emitters, [
      ...shared('setMaxListeners getMaxListeners addListener on prependListener once prependOnceListener ' +
        'eventNames listenerCount listeners rawListeners emit off removeListener removeAllListeners', 'call', '.prototype.'),
      ...emitters.filter(Boolean).map(name => [nameOf(name, moduleId), 'constructor']),
    ]),
    batch('emitter-statics', emitterStatics, emitters, [
      ...shared('init setMaxListeners getMaxListeners listenerCount once on getEventListeners addAbortListener'),
      ...shared('EventEmitter EventEmitterAsyncResource', 'constructor'),
      ...shared('captureRejections defaultMaxListeners', 'getter'),
      ...shared('usingDomains captureRejectionSymbol kMaxEventTargetListeners kMaxEventTargetListenersWarned errorMonitor', 'value'),
    ]),
    batch('constructor-aliases', constructorAliases, names, [
      ...paths(names, 'Readable Writable Duplex Transform PassThrough Stream', 'constructor', '.', moduleId),
      ...paths(names, 'pipeline', 'call', '.', moduleId),
      ...(base ? paths(['', 'Stream'], 'pipe', 'call', '.prototype.') : []),
    ]),
  ]
}

async function readableOperations(require, names) {
  const assert = require('node:assert/strict')
  const streams = require('node:stream')
  for (const name of names) {
    const Type = streams[name]
    function source() {
      const stream = new Type({ objectMode: true, read() {} })
      for (const item of [1, 2, 3, 4]) assert.equal(stream.push(item), true)
      assert.equal(stream.push(null), false)
      return stream
    }
    assert.deepEqual(await source().toArray(), [1, 2, 3, 4])
    assert.deepEqual(await source().map(async n => n * 2).toArray(), [2, 4, 6, 8])
    assert.deepEqual(await source().filter(n => n % 2 === 1).toArray(), [1, 3])
    assert.deepEqual(await source().flatMap(n => [n, -n]).toArray(), [1, -1, 2, -2, 3, -3, 4, -4])
    assert.deepEqual(await source().drop(2).toArray(), [3, 4])
    assert.deepEqual(await source().take(2).toArray(), [1, 2])
    assert.equal(await source().some(n => n === 2), true)
    assert.equal(await source().every(async n => n > 0), true)
    assert.equal(await source().find(n => n > 2), 3)
    assert.equal(await source().reduce((n, m) => n + m, 10), 20)
    const items = []
    await source().forEach(n => items.push(n))
    assert.deepEqual(items, [1, 2, 3, 4])
    const input = source()
    const first = input.iterator({ destroyOnReturn: false })
    assert.deepEqual(await first.next(), { value: 1, done: false })
    await first.return()
    assert.equal(input.destroyed, false)
    const rest = input[Symbol.asyncIterator]()
    assert.deepEqual(await rest.next(), { value: 2, done: false })
    await rest.return()
    assert.equal(input.destroyed, true)
  }
  return names.length
}

async function readableState(require, names) {
  const assert = require('node:assert/strict')
  const streams = require('node:stream')
  const { once } = require('node:events')
  for (const name of names) {
    const Type = streams[name]
    const input = new Type({ highWaterMark: 8, read() {} })
    assert.equal(input.readable, true)
    assert.equal(input.readableAborted, false)
    assert.equal(input.readableDidRead, false)
    assert.equal(input.readableFlowing, null)
    assert.equal(input.readableHighWaterMark, 8)
    assert.equal(input.readableObjectMode, false)
    const queue = input.readableBuffer
    assert.deepEqual(queue, [])
    assert.equal(input.push(Buffer.from('bc')), true)
    assert.equal(input.unshift(Buffer.from('a')), true)
    assert.equal(input.readableBuffer, queue)
    assert.equal(input.readableLength, 3)
    assert.deepEqual(input.readableBuffer, [Buffer.from('a'), Buffer.from('bc')])
    assert.equal(input.setEncoding('utf8'), input)
    assert.equal(input.readableEncoding, 'utf8')
    assert.equal(input.read(2), 'ab')
    assert.equal(input.readableDidRead, true)
    assert.equal(input.readableLength, 1)
    assert.equal(input.pause(), input)
    assert.equal(input.isPaused(), true)
    assert.equal(input.readableFlowing, false)
    assert.equal(input.read(), 'c')
    assert.deepEqual(queue, [])
    const ended = once(input, 'end')
    input.push(null)
    assert.equal(input.resume(), input)
    await ended
    assert.equal(input.readableEnded, true)
    assert.equal(input.readable, false)
    input.destroy()

    const wrapped = new Type({ read() {} })
    const legacy = new streams.Stream()
    assert.equal(wrapped.wrap(legacy), wrapped)
    legacy.emit('data', Buffer.from('wrapped'))
    assert.equal(wrapped.read().toString(), 'wrapped')
    legacy.emit('end')
    wrapped.destroy()

    const source = new Type({ read() {} })
    const target = new streams.PassThrough()
    assert.equal(source.pipe(target), target)
    source.push(Buffer.from('one'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(target.read().toString(), 'one')
    assert.equal(source.unpipe(target), source)
    source.push(Buffer.from('two'))
    assert.equal(target.read(), null)
    assert.equal(source.read().toString(), 'two')
    source.destroy()
    target.destroy()
  }
  return names.length
}

async function writableState(require, names) {
  const assert = require('node:assert/strict')
  const streams = require('node:stream')
  const { once } = require('node:events')
  for (const name of names) {
    const Type = streams[name]
    const chunks = []
    const output = new Type({
      highWaterMark: 2,
      write(chunk, encoding, done) { chunks.push(chunk.toString()); done() },
    })
    assert.equal(output.writableObjectMode, false)
    assert.equal(output.writableHighWaterMark, 2)
    assert.equal(output.writable, true)
    assert.equal(output.writableFinished, false)
    assert.equal(output.writableEnded, false)
    assert.equal(output.setDefaultEncoding('hex'), output)
    assert.equal(output.cork(), undefined)
    assert.equal(output.writableCorked, 1)
    assert.equal(output.write('6869'), false)
    assert.equal(output.writableNeedDrain, true)
    assert.equal(output.writableLength, 2)
    assert.equal(output.writableBuffer[0].chunk.toString(), 'hi')
    assert.deepEqual(chunks, [])
    const drained = once(output, 'drain')
    assert.equal(output.uncork(), undefined)
    await drained
    assert.equal(output.writableCorked, 0)
    assert.equal(output.writableNeedDrain, false)
    const done = once(output, 'finish')
    assert.equal(output.end('21'), output)
    assert.equal(output.writableEnded, true)
    await done
    assert.equal(output.writableFinished, true)
    assert.equal(output.writable, false)
    assert.deepEqual(chunks, ['hi', '!'])
    output.destroy()
  }
  return names.length
}

async function disposeStreams(require, names) {
  const assert = require('node:assert/strict')
  const streams = require('node:stream')
  for (const name of names) {
    const Type = streams[name]
    const stream = new Type()
    const errors = []
    stream.on('error', error => errors.push(error))
    assert.equal(stream.errored, null)
    assert.equal(stream.closed, false)
    assert.equal(stream.destroyed, false)
    assert.equal(await stream[Symbol.asyncDispose](), undefined)
    assert.equal(stream.destroyed, true)
    assert.equal(stream.closed, true)
    assert.equal(stream.errored.code, 'ABORT_ERR')
    assert.deepEqual(errors, [stream.errored])
    if (name === 'Writable') assert.equal(stream.writableAborted, true)
    else assert.equal(stream.readableAborted, true)
    const rejected = new Type()
    const closing = new Promise(resolve => rejected.once('close', resolve))
    const reason = Error('callback')
    rejected.on('error', error => errors.push(error))
    rejected[Symbol.for('nodejs.rejection')](reason, 'data')
    await closing
    assert.equal(errors.pop(), reason)
    assert.equal(rejected.errored, reason)
    const closed = new Type()
    assert.equal(closed.destroy(), closed)
    assert.equal(closed.destroyed, true)
  }
  return names.length
}

async function streamStatics(require, [moduleId, names]) {
  const assert = require('node:assert/strict')
  const types = require(moduleId)
  const { once } = require('node:events')
  for (const name of names) {
    const Type = name ? types[name] : types
    const prior = Type.getDefaultHighWaterMark(false)
    try {
      Type.setDefaultHighWaterMark(false, 39)
      const sample = new Type.PassThrough()
      assert.equal(sample.readableHighWaterMark, 39)
      assert.equal(sample.writableHighWaterMark, 39)
      sample.destroy()
    } finally {
      Type.setDefaultHighWaterMark(false, prior)
    }
    const [a, b] = Type.duplexPair()
    assert.equal(Type.isReadable(a), true)
    assert.equal(Type.isWritable(b), true)
    assert.equal(Type.isDisturbed(b), false)
    const received = once(b, 'data')
    a.write('pair')
    assert.equal((await received)[0].toString(), 'pair')
    assert.equal(Type.isDisturbed(b), true)
    a.destroy()
    b.destroy()

    const input = new Type.PassThrough()
    assert.equal(Type.isDestroyed(input), false)
    const rejected = once(input, 'error')
    const reason = Error('sample')
    assert.equal(Type.destroy(input, reason), undefined)
    assert.equal((await rejected)[0], reason)
    assert.equal(Type.isDestroyed(input), true)
    assert.equal(Type.isErrored(input), true)
    const controller = new AbortController()
    const cancelled = new Type.PassThrough()
    const failure = once(cancelled, 'error')
    assert.equal(Type.addAbortSignal(controller.signal, cancelled), cancelled)
    controller.abort('cancel')
    assert.equal((await failure)[0].code, 'ABORT_ERR')

    const sink = new Type.Writable({ write(data, encoding, done) { done() } })
    const completed = new Promise((resolve, reject) => {
      const remove = Type.finished(sink, error => {
        remove()
        if (error) reject(error)
        else resolve()
      })
    })
    const finished = Type.promises.finished(sink)
    sink.end('end')
    await Promise.all([completed, finished])
    assert.equal(sink.writableFinished, true)
    const composed = Type.compose(new Type.PassThrough(), new Type.PassThrough())
    composed.end('through')
    assert.equal(await require('node:stream/consumers').text(composed), 'through')
  }
  return names.length
}

async function streamFactories(require, names) {
  const assert = require('node:assert/strict')
  const streams = require('node:stream')
  for (const name of names) {
    const Type = streams[name]
    const state = name === 'Writable' ? Type.WritableState : Type.ReadableState
    const target = new Type()
    const buffer = new state({ objectMode: true, highWaterMark: 3 }, target, name !== 'Readable' && name !== 'Writable')
    assert.equal(buffer.length, 0)
    assert.equal(buffer.objectMode, true)
    assert.equal(buffer.highWaterMark, 3)
    assert.equal(streams.Writable[Symbol.hasInstance](target), name !== 'Readable')
    target.destroy()
    if (name === 'Writable') continue
    const legacy = new streams.Stream()
    legacy.destroy = () => {}
    const wrapped = Type.wrap(legacy)
    legacy.emit('data', 'legacy')
    legacy.emit('end')
    assert.deepEqual(await wrapped.toArray(), ['legacy'])
    const from = Type.from([1, 2, 3])
    assert.deepEqual(await from.toArray(), [1, 2, 3])
    from.destroy()
  }
  return names.length
}

async function streamAdapters(require, names) {
  const assert = require('node:assert/strict')
  const streams = require('node:stream')
  const { text } = require('node:stream/consumers')
  const { ReadableStream, WritableStream } = require('node:stream/web')
  for (const name of names) {
    const Type = streams[name]
    const received = []
    const readable = new ReadableStream({ start(c) { c.enqueue(Buffer.from('from')); c.close() } })
    const writable = new WritableStream({ write(chunk) { received.push(Buffer.from(chunk).toString()) } })
    const pair = name !== 'Readable' && name !== 'Writable'
    const node = Type.fromWeb(pair ? { readable, writable } : name === 'Readable' ? readable : writable)
    const inputText = name !== 'Writable' ? text(node) : null
    if (name !== 'Readable') {
      const done = streams.promises.finished(node, { readable: false })
      node.end('out')
      await done
      assert.deepEqual(received, ['out'])
    }
    if (inputText) assert.equal(await inputText, 'from')
    const peer = new streams.PassThrough()
    const web = Type.toWeb(peer)
    const outputText = text(pair ? web.readable : name === 'Readable' ? web : peer)
    if (name === 'Readable') peer.end('to')
    else {
      const writer = (pair ? web.writable : web).getWriter()
      await writer.write(Buffer.from('to'))
      await writer.close()
    }
    assert.equal(await outputText, 'to')
  }
  return names.length
}

async function consume(require) {
  const assert = require('node:assert/strict')
  const readers = require('node:stream/consumers')
  const { Readable } = require('node:stream')
  const source = () => Readable.from([Buffer.from([0xe4]), Buffer.from([0xb8, 0xad, 0x21])])
  for (const name of ['arrayBuffer', 'buffer', 'blob', 'bytes', 'text', 'json']) {
    assert.equal(readers[name][Symbol.toStringTag], 'AsyncFunction')
  }
  const array = await readers.arrayBuffer(source())
  assert.ok(array instanceof ArrayBuffer)
  assert.equal(Buffer.from(array).toString(), '中!')
  const buffer = await readers.buffer(source())
  assert.ok(Buffer.isBuffer(buffer))
  assert.equal(buffer.toString(), '中!')
  const blob = await readers.blob(source())
  assert.equal(blob.size, 4)
  assert.equal(await blob.text(), '中!')
  const bytes = await readers.bytes(source())
  assert.equal(bytes.constructor, Uint8Array)
  assert.deepEqual([...bytes], [228, 184, 173, 33])
  assert.equal(await readers.text(source()), '中!')
  assert.deepEqual(await readers.json(Readable.from(['{"a":', '42}'])), { a: 42 })
  return 'ok'
}

async function promiseStreams(require) {
  const assert = require('node:assert/strict')
  const streams = require('node:stream')
  const custom = Symbol.for('nodejs.util.promisify.custom')
  const results = []
  assert.equal(streams.once[Symbol.toStringTag], 'AsyncFunction')
  for (const api of [streams.promises, require('node:stream/promises'),
    { pipeline: streams.pipeline[custom], finished: streams.finished[custom] }]) {
    const output = new streams.Writable({ write(chunk, enc, done) { results.push(chunk.toString()); done() } })
    const done = api.finished(output)
    assert.equal(await api.pipeline(streams.Readable.from(['a', 'b']), output), undefined)
    assert.equal(await done, undefined)
  }
  assert.deepEqual(results, ['a', 'b', 'a', 'b', 'a', 'b'])
  return results
}

// 默认启动参数未启用实验性迭代协议。写入端也不能作为管道源，均仅登记拒绝行为。
async function unsupportedReads(require, readers) {
  const assert = require('node:assert/strict')
  const streams = require('node:stream')
  for (const name of readers) {
    const input = new streams[name]()
    assert.throws(() => input[Symbol.for('Stream.toAsyncStreamable')](), { code: 'ERR_STREAM_ITER_MISSING_FLAG' })
    input.destroy()
  }
  const target = new streams.PassThrough()
  const output = new streams.Writable()
  const failure = new Promise(resolve => output.once('error', resolve))
  assert.equal(output.pipe(target), undefined)
  assert.equal((await failure).code, 'ERR_STREAM_CANNOT_PIPE')
  assert.equal(output.destroyed, true)
  assert.equal(target.readableLength, 0)
  target.destroy()
  return 'ok'
}

function instance(names, calls, getters, symbols = []) {
  return [
    ...paths(names, calls, 'call', '.prototype.'),
    ...(getters ? paths(names, getters, 'getter', '.prototype.') : []),
    ...names.flatMap(name => symbols.map(symbol => [nameOf(name) + '.prototype[Symbol.' + symbol + ']', 'call'])),
  ]
}

async function webReaders(require, web, check, moduleEntry) {
  const assert = require('node:assert/strict')
  let controller
  const source = new web.ReadableStream({ start(c) { controller = c } })
  check(source, 'ReadableStream')
  check(controller, 'ReadableStreamDefaultController')
  assert.equal(controller.desiredSize, 1)
  controller.enqueue('one')
  assert.equal(controller.desiredSize, 0)
  controller.close()
  const reader = new web.ReadableStreamDefaultReader(source)
  check(reader, 'ReadableStreamDefaultReader')
  assert.equal(source.locked, true)
  assert.deepEqual(await reader.read(), { value: 'one', done: false })
  assert.equal((await reader.read()).done, true)
  assert.equal(await reader.closed, undefined)
  reader.releaseLock()
  assert.equal(source.locked, false)
  const reasons = []
  const create = () => new web.ReadableStream({ cancel(reason) { reasons.push(reason) } })
  const second = create().getReader()
  assert.equal(await second.cancel('reader'), undefined)
  assert.equal(await create().cancel('stream'), undefined)
  assert.deepEqual(reasons, ['reader', 'stream'])
  const failure = Error('unreadable')
  const failed = new web.ReadableStream({ start(c) { c.error(failure) } })
  await assert.rejects(failed.getReader().read(), error => error === failure)
  const input = () => web.ReadableStream.from(['a', 'b'])
  const [a, b] = input().tee()
  assert.deepEqual(await Array.fromAsync(a.values()), ['a', 'b'])
  assert.deepEqual(await Array.fromAsync(b[Symbol.asyncIterator]()), ['a', 'b'])
  if (moduleEntry) {
    const branches = web.ReadableStreamTee(input(), true)
    for (const branch of branches) assert.deepEqual(await Array.fromAsync(branch), ['a', 'b'])
  }
  const output = []
  const upper = input().pipeThrough(new web.TransformStream({ transform(v, c) { c.enqueue(v.toUpperCase()) } }))
  assert.equal(await upper.pipeTo(new web.WritableStream({ write(value) { output.push(value) } })), undefined)
  assert.deepEqual(output, ['A', 'B'])
}

async function webBytes(require, web, check) {
  const assert = require('node:assert/strict')
  let controller
  const source = new web.ReadableStream({ type: 'bytes', start(c) { controller = c } })
  check(controller, 'ReadableByteStreamController')
  assert.equal(controller.desiredSize, 0)
  const reader = new web.ReadableStreamBYOBReader(source)
  check(reader, 'ReadableStreamBYOBReader')
  const first = reader.read(new Uint8Array(4))
  const request = controller.byobRequest
  check(request, 'ReadableStreamBYOBRequest')
  request.view.set([2, 3])
  request.respond(2)
  assert.deepEqual([...(await first).value], [2, 3])
  assert.equal(request.view, null)
  const pending = reader.read(new Uint8Array(3))
  const next = controller.byobRequest
  const view = next.view.subarray(0, 2)
  view.set([4, 5])
  next.respondWithNewView(view)
  assert.deepEqual([...(await pending).value], [4, 5])
  controller.enqueue(Uint8Array.of(6))
  assert.deepEqual([...(await reader.read(new Uint8Array(1))).value], [6])
  controller.close()
  assert.equal(await reader.closed, undefined)
  reader.releaseLock()
  assert.equal(source.locked, false)
  let reason
  const stop = new web.ReadableStream({ type: 'bytes', cancel(value) { reason = value } })
  assert.equal(await new web.ReadableStreamBYOBReader(stop).cancel('done'), undefined)
  assert.equal(reason, 'done')
  const failure = Error('byte stream')
  const failed = new web.ReadableStream({ type: 'bytes', start(c) { c.error(failure) } })
  await assert.rejects(failed.getReader().read(), error => error === failure)
}

async function webWriters(require, web, check) {
  const assert = require('node:assert/strict')
  const entries = []
  let controller
  const output = new web.WritableStream({
    start(c) { controller = c },
    write(value) { entries.push(value) },
    close() { entries.push('closed') },
  })
  check(output, 'WritableStream')
  check(controller, 'WritableStreamDefaultController')
  const writer = new web.WritableStreamDefaultWriter(output)
  check(writer, 'WritableStreamDefaultWriter')
  assert.equal(output.locked, true)
  assert.equal(writer.desiredSize, 1)
  assert.equal(await writer.ready, undefined)
  assert.equal(await writer.write('value'), undefined)
  assert.equal(await writer.close(), undefined)
  assert.equal(await writer.closed, undefined)
  writer.releaseLock()
  assert.equal(output.locked, false)
  assert.deepEqual(entries, ['value', 'closed'])
  const writable = () => new web.WritableStream({
    start(c) { controller = c },
    abort(reason) { entries.push(reason) },
    close() { entries.push('close') },
  })
  const aborted = writable()
  const signal = controller.signal
  assert.equal(signal.aborted, false)
  await aborted.getWriter().abort('writer')
  assert.equal(signal.aborted, true)
  assert.equal(signal.reason, 'writer')
  await writable().abort('stream')
  await writable().close()
  assert.deepEqual(entries.slice(2), ['writer', 'stream', 'close'])
  const failure = new Error('failed write')
  const failed = writable().getWriter()
  controller.error(failure)
  await assert.rejects(failed.closed, error => error === failure)
}

async function webTransforms(require, web, check) {
  const assert = require('node:assert/strict')
  let controller
  const create = () => new web.TransformStream({ start(c) { controller = c } })
  const stream = create()
  check(stream, 'TransformStream')
  check(controller, 'TransformStreamDefaultController')
  assert.equal(controller.desiredSize, 0)
  const reader = stream.readable.getReader()
  const writer = stream.writable.getWriter()
  controller.enqueue('first')
  assert.equal((await reader.read()).value, 'first')
  controller.terminate()
  assert.equal((await reader.read()).done, true)
  await assert.rejects(writer.closed, TypeError)
  const failure = new Error('failed transform')
  const failed = create()
  controller.error(failure)
  await assert.rejects(failed.readable.getReader().read(), error => error === failure)
  await assert.rejects(failed.writable.getWriter().closed, error => error === failure)
  const bytes = new web.ByteLengthQueuingStrategy({ highWaterMark: 7 })
  const count = new web.CountQueuingStrategy({ highWaterMark: 3 })
  check(bytes, 'ByteLengthQueuingStrategy')
  check(count, 'CountQueuingStrategy')
  assert.equal(bytes.highWaterMark, 7)
  assert.equal(count.highWaterMark, 3)
  assert.equal(bytes.size(new Uint16Array(3)), 6)
  assert.equal(count.size(new Uint16Array(3)), 1)
}

async function webCodecs(require, web, check) {
  const assert = require('node:assert/strict')
  const encoder = new web.TextEncoderStream()
  const decoder = new web.TextDecoderStream('utf-8', { fatal: true, ignoreBOM: true })
  const zip = new web.CompressionStream('gzip')
  const unzip = new web.DecompressionStream('gzip')
  check(encoder, 'TextEncoderStream')
  check(decoder, 'TextDecoderStream')
  check(zip, 'CompressionStream')
  check(unzip, 'DecompressionStream')
  assert.equal(encoder.encoding, 'utf-8')
  assert.equal(decoder.encoding, 'utf-8')
  assert.equal(decoder.fatal, true)
  assert.equal(decoder.ignoreBOM, true)
  let source = web.ReadableStream.from(['a', '好'])
  for (const pair of [encoder, zip, unzip, decoder]) {
    source = source.pipeThrough({ readable: pair.readable, writable: pair.writable })
  }
  assert.equal((await Array.fromAsync(source)).join(''), 'a好')
}

function webCase(name, run, descriptions) {
  const entries = []
  for (const [type, calls, getters] of descriptions) {
    const api = 'node:stream/web.' + type
    entries.push([api, /Controller|Request/.test(type) ? 'error' : 'constructor'])
    for (const [names, kind] of [[calls, 'call'], [getters, 'getter']]) {
      if (names) for (const key of names.split(' ')) entries.push([api + '.prototype.' + key, kind])
    }
    if (!type.startsWith('Text')) entries.push([api + '.prototype[Symbol.toStringTag]', 'value'])
    entries.push([api + '.prototype[Symbol.for("nodejs.util.inspect.custom")]', 'call'])
  }
  if (name === 'readers') {
    entries.push(['node:stream/web.ReadableStream.from', 'call'])
    entries.push(['node:stream/web.ReadableStreamTee', 'call'], ['node:stream/web.ReadableStream.prototype[Symbol.asyncIterator]', 'call'])
  }
  const test = sample('web-' + name, run, null, entries, ['node:stream/web'])
  test.source = `
    const web = require('node:stream/web')
    const assert = require('node:assert/strict')
    function check(instance, name) {
      const Type = web[name]
      assert.ok(instance instanceof Type)
      assert.equal(instance.constructor, Type)
      if (/Controller|Request/.test(name)) {
        assert.throws(() => new Type(), { name: 'TypeError', message: 'Illegal constructor', code: 'ERR_ILLEGAL_CONSTRUCTOR' })
      }
      if (!name.startsWith('Text')) assert.equal(instance[Symbol.toStringTag], name)
      const text = instance[Symbol.for('nodejs.util.inspect.custom')](2, {})
      assert.ok(text.startsWith(name + ' '), text)
    }
    await (${run.toString()})(require, web, check, true)
    return 'ok'
  `
  return test
}

export function streamStaticCase(moduleId, names) {
  const id = moduleId === 'node:stream' ? 'static' : moduleId.slice(5) + '-static'
  return sample(id, streamStatics, [moduleId, names], [
    ...paths(names, 'duplexPair isReadable isWritable isDisturbed isDestroyed isErrored destroy addAbortSignal finished compose setDefaultHighWaterMark getDefaultHighWaterMark', 'call', '.', moduleId),
    ...paths(names, 'promises', 'getter', '.', moduleId),
  ], [moduleId])
}

// 两个入口各自创建流并执行断言。全局入口没有模块专属的 ReadableStreamTee。
export function webStreamCases(build) {
  return [
    build('readers', webReaders, [
      ['ReadableStream', 'cancel getReader pipeThrough pipeTo tee values', 'locked'],
      ['ReadableStreamDefaultReader', 'read releaseLock cancel', 'closed'],
      ['ReadableStreamDefaultController', 'enqueue close error', 'desiredSize'],
    ]),
    build('bytes', webBytes, [
      ['ReadableStreamBYOBReader', 'read releaseLock cancel', 'closed'],
      ['ReadableStreamBYOBRequest', 'respond respondWithNewView', 'view'],
      ['ReadableByteStreamController', 'enqueue close error', 'byobRequest desiredSize'],
    ]),
    build('writers', webWriters, [
      ['WritableStream', 'abort close getWriter', 'locked'],
      ['WritableStreamDefaultWriter', 'abort close releaseLock write', 'closed desiredSize ready'],
      ['WritableStreamDefaultController', 'error', 'signal'],
    ]),
    build('transforms', webTransforms, [
      ['TransformStream', '', 'readable writable'],
      ['TransformStreamDefaultController', 'enqueue error terminate', 'desiredSize'],
      ['ByteLengthQueuingStrategy', '', 'highWaterMark size'],
      ['CountQueuingStrategy', '', 'highWaterMark size'],
    ]),
    build('codecs', webCodecs, [
      ['TextEncoderStream', '', 'encoding readable writable'],
      ['TextDecoderStream', '', 'encoding fatal ignoreBOM readable writable'],
      ['CompressionStream', '', 'readable writable'],
      ['DecompressionStream', '', 'readable writable'],
    ]),
  ]
}

export function streamReviewCases() {
  const consumers = ['arrayBuffer', 'buffer', 'blob', 'bytes', 'text', 'json']
  const readers = types.filter(name => name !== 'Writable')
  const writers = types.filter(name => name !== 'Readable')
  return [
    ...streamAliasCases('node:stream', owners),
    ...webStreamCases(webCase),
    sample('unsupported-reads', unsupportedReads, readers, [
      ...readers.map(name => [nameOf(name) + '.prototype[Symbol.for("Stream.toAsyncStreamable")]', 'error']),
      ['node:stream.Writable.prototype.pipe', 'error'],
    ]),
    streamStaticCase('node:stream', owners),
    sample('factories', streamFactories, types, [
      ...paths(readers, 'wrap from'),
      ...paths(readers, 'ReadableState', 'constructor'),
      ['node:stream.Writable.WritableState', 'constructor'],
      ['node:stream.Writable[Symbol.hasInstance]', 'call'],
    ]),
    sample('adapters', streamAdapters, types, paths(types, 'fromWeb toWeb')),
    sample('consumers', consume, null, consumers.flatMap(name => [
      ['node:stream/consumers.' + name, 'call'],
      ['node:stream/consumers.' + name + '[Symbol.toStringTag]', 'value'],
    ]), ['node:stream/consumers']),
    sample('promises', promiseStreams, null, [
      ['node:stream.once[Symbol.toStringTag]', 'value'],
      ...['pipeline', 'finished'].flatMap(name => [
        ['node:stream.promises.' + name, 'call'],
        ['node:stream/promises.' + name, 'call'],
        ['node:stream.' + name + '[Symbol.for("nodejs.util.promisify.custom")]', 'call'],
      ]),
    ], ['node:stream', 'node:stream/promises']),
    sample('readable-operations', readableOperations, readers,
      instance(readers, 'drop take every some find map filter flatMap forEach reduce toArray iterator', '', ['asyncIterator'])),
    sample('readable-state', readableState, readers, instance(readers,
      'push unshift read setEncoding pause isPaused resume wrap pipe unpipe',
      'readable readableAborted readableDidRead readableFlowing readableHighWaterMark readableObjectMode readableLength readableBuffer readableEncoding readableEnded')),
    sample('writable-state', writableState, writers, instance(writers, 'setDefaultEncoding cork uncork write end',
      'writable writableHighWaterMark writableObjectMode writableFinished writableEnded writableCorked writableNeedDrain writableLength writableBuffer')),
    sample('dispose', disposeStreams, types, [
      ...instance(types, 'destroy', 'closed destroyed errored', ['asyncDispose', 'for("nodejs.rejection")']),
      ['node:stream.Writable.prototype.writableAborted', 'getter'],
    ]),
  ]
}
