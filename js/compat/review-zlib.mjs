import zlib from 'node:zlib'
import { streamAliasCases } from './review-streams.mjs'

// 在锁定 Node 上准备短小的独立压缩输入，保证解码测试不会只消费本端编码器的输出。
const sample = Buffer.from('codec:中文/abc\0end')
const pairs = [
  ['Deflate', 'Inflate'], ['Gzip', 'Gunzip'], ['Gzip', 'Unzip'], ['DeflateRaw', 'InflateRaw'],
  ['BrotliCompress', 'BrotliDecompress'], ['ZstdCompress', 'ZstdDecompress'],
]
const key = name => name[0].toLowerCase() + name.slice(1)

function scenario(name, checks, routine, input) {
  const id = 'behavior/zlib-' + name
  const verificationTypes = {}
  for (const [type, fields] of Object.entries(checks)) {
    for (const field of fields) verificationTypes['node:zlib.' + field] = type
  }
  const apis = Object.keys(verificationTypes)
  return {
    id, filename: id + '.cjs', category: 'behavior', modules: ['node:zlib'], apis, verifiedApis: apis,
    verificationTypes, source: 'return await (' + routine.toString() + ')(require, ' + JSON.stringify(input) + ')',
  }
}

function table(require, expected) {
  const assert = require('node:assert/strict')
  const z = require('node:zlib')
  assert.equal(Object.getPrototypeOf(z.constants), null)
  assert.equal(Object.isFrozen(z.codes), true)
  for (const [group, key, value] of expected) {
    const table = group ? z[group] : z
    const actual = table[key]
    assert.equal(typeof actual, key.startsWith('-') ? 'string' : 'number')
    assert.equal(String(actual), value, group + '.' + key)
    if (group === 'codes') assert.equal(table[actual], key.startsWith('-') ? Number(key) : key)
  }
  assert.equal(z.crc32('123456789'), 0xcbf43926)
  assert.equal(z.crc32(Buffer.from('56789'), z.crc32('1234')), 0xcbf43926)
  return 'ok'
}

function constantCase() {
  // Infinity 也需要完整保留，因此传输数值的字面文本，并分别核对键、类型和值。
  const rows = []
  const value = ['constants', 'codes']
  for (const group of ['', 'constants', 'codes']) {
    const table = group ? zlib[group] : zlib
    for (const field of Object.getOwnPropertyNames(table)) {
      if (!group && typeof table[field] !== 'number') continue
      if (/^\d+$/.test(field)) continue
      rows.push([group, field, String(table[field])])
      value.push(!group ? field : field.startsWith('-') ? 'codes["' + field + '"]' : group + '.' + field)
    }
  }
  return scenario('constants', { value, call: ['crc32'] }, table, rows)
}

async function codec(require, spec) {
  const assert = require('node:assert/strict')
  const z = require('node:zlib')
  const { name, method, decoder, encoding, fixture, original } = spec
  const Type = z[name]
  const input = Buffer.from(fixture, 'base64')
  const plain = Buffer.from(original, 'base64')
  const options = { chunkSize: 128, info: true }
  function run(fn, bytes, opts) {
    return new Promise((resolve, reject) => {
      let returned = false
      const result = z[fn](bytes, opts, (error, value) => {
        if (!returned) reject(Error('Early callback: ' + fn))
        else if (error) reject(error)
        else resolve(value)
      })
      assert.equal(result, undefined)
      returned = true
    })
  }
  async function check(output) {
    assert.equal(Buffer.isBuffer(output), true)
    assert.deepEqual(encoding ? await run(decoder, output, {}) : output, plain)
  }

  // 回调与同步入口分别校验真实输出、实际处理输入的引擎和消耗字节数。
  const view = new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  const asyncResult = await run(method, view, options)
  const syncResult = z[method + 'Sync'](view, options)
  for (const { buffer, engine } of [asyncResult, syncResult]) {
    assert.ok(engine instanceof Type)
    assert.equal(engine.bytesWritten, input.length)
    await check(buffer)
  }
  assert.throws(() => new Type({ chunkSize: 63 }), { code: 'ERR_OUT_OF_RANGE' })
  const early = z['create' + name]()
  assert.ok(early instanceof Type)
  const closed = await new Promise(resolve => early.close(resolve))
  assert.equal(closed.code, 'ERR_STREAM_PREMATURE_CLOSE')
  assert.equal(early.closed, true)
  assert.equal(early.readableAborted, true)
  assert.throws(() => early.reset(), { code: 'ERR_INTERNAL_ASSERTION' })

  // 每个构造器都操作自己的 Transform，包含缓冲期间的背压和正常完成后的状态。
  const stream = new Type({ writableHighWaterMark: 2, readableHighWaterMark: 128 })
  assert.equal(stream.reset(), undefined)
  assert.equal(stream.readable, true)
  assert.equal(stream.writable, true)
  assert.equal(stream.readableDidRead, false)
  assert.equal(stream.readableAborted, false)
  assert.equal(stream.writableFinished, false)
  assert.equal(stream.writableEnded, false)
  assert.equal(stream.readableEnded, false)
  assert.equal(stream.writableHighWaterMark, 2)
  assert.equal(stream.readableHighWaterMark, 128)
  assert.equal(stream.readableObjectMode, false)
  assert.equal(stream.writableObjectMode, false)
  assert.equal(stream.readableBuffer.length, 0)
  assert.equal(stream.readableLength, 0)
  assert.equal(stream.readableEncoding, null)
  assert.equal(stream.readableFlowing, null)
  assert.equal(stream.setDefaultEncoding('utf8'), stream)
  assert.equal(Type.isReadable(stream), true)
  assert.equal(Type.isWritable(stream), true)
  assert.equal(Type.isDestroyed(stream), false)
  assert.equal(Type.isErrored(stream), false)
  assert.equal(Type.isDisturbed(stream), false)
  const parts = []
  const complete = new Promise((resolve, reject) => Type.finished(stream, error => error ? reject(error) : resolve()))
  const drained = Type.once(stream, 'drain')
  const ended = Type.once(stream, 'close')
  stream.on('data', data => parts.push(data))
  stream.cork()
  assert.equal(stream.writableCorked, 1)
  assert.equal(stream.write(input), false)
  assert.equal(stream.writableLength, input.length)
  assert.equal(stream.writableNeedDrain, true)
  assert.equal(stream.writableBuffer.length, 1)
  stream.uncork()
  await drained
  assert.equal(stream.writableCorked, 0)
  assert.equal(stream.writableNeedDrain, false)
  await new Promise((resolve, reject) => stream.flush(error => error ? reject(error) : resolve()))
  assert.equal(stream.end(), stream)
  await Promise.all([complete, ended])
  assert.equal(stream.errored, null)
  assert.equal(stream.destroyed, true)
  assert.equal(stream.closed, true)
  assert.equal(stream.readableEnded, true)
  assert.equal(stream.writableEnded, true)
  assert.equal(stream.writableFinished, true)
  assert.equal(stream.readableDidRead, true)
  assert.equal(Type.isDisturbed(stream), true)
  assert.equal(stream.bytesWritten, input.length)
  await check(Buffer.concat(parts))
  return 'ok'
}

function codecCase(spec) {
  const { name, method } = spec
  const prefix = name + '.prototype.'
  return scenario(method, {
    constructor: [name],
    call: [
      method, method + 'Sync', 'create' + name,
      ...['isReadable', 'isWritable', 'isDestroyed', 'isErrored', 'isDisturbed', 'finished', 'once'].map(k => name + '.' + k),
      ...['reset', 'close', 'setDefaultEncoding', 'on', 'cork', 'uncork', 'write', 'flush', 'end'].map(k => prefix + k),
    ],
    getter: [
      'readable', 'writable', 'readableDidRead', 'readableAborted', 'writableFinished', 'writableEnded', 'readableEnded',
      'writableHighWaterMark', 'readableHighWaterMark', 'readableObjectMode', 'writableObjectMode', 'readableBuffer',
      'readableLength', 'readableEncoding', 'readableFlowing', 'writableCorked', 'writableLength', 'writableNeedDrain',
      'writableBuffer', 'errored', 'destroyed', 'closed',
    ].map(k => prefix + k),
  }, codec, spec)
}

export function zlibReviewCases() {
  const cases = [constantCase()]
  const original = sample.toString('base64')
  const seen = new Set()
  const parameters = []
  for (const [encoder, decoder] of pairs) {
    const packed = zlib[key(encoder) + 'Sync'](sample)
    for (const name of [encoder, decoder]) {
      if (seen.has(name)) continue
      seen.add(name)
      const encoding = name === encoder
      const fixture = encoding ? original : packed.toString('base64')
      const spec = { name, method: key(name), encoding, fixture, original, decoder: key(decoder) }
      cases.push(codecCase(spec), operatorCase(spec), streamPathCase(spec))
      if (!name.startsWith('Zstd')) parameters.push(spec)
    }
  }
  cases.push(scenario('params', {
    call: parameters.map(({ name }) => name + '.prototype.params'),
  }, changes, parameters))
  cases.push(scenario('reset-frames', {
    call: ['DeflateRaw.prototype.reset', 'BrotliCompress.prototype.reset', 'ZstdCompress.prototype.reset'],
    error: ['Gzip.prototype.reset', 'Deflate.prototype.params'],
  }, resetFrames))
  return [...cases, ...streamAliasCases('node:zlib', [...seen])]
}
// 每个操作都从实际编解码器创建新的读取端，避免把先前操作返回的普通 Readable 计到编解码器路径。
async function operators(require, spec) {
  const assert = require('node:assert/strict')
  const Type = require('node:zlib')[spec.name]
  const input = Buffer.from(spec.fixture, 'base64')
  function create() {
    const codec = new Type()
    codec.end(input)
    return codec
  }
  async function collect(iterator) {
    const chunks = []
    for await (const chunk of iterator) chunks.push(chunk)
    return Buffer.concat(chunks)
  }
  const bytes = await collect(create()[Symbol.asyncIterator]())
  assert.ok(bytes.length > 0)
  assert.deepEqual(await collect(create().iterator({ destroyOnReturn: false })), bytes)
  assert.deepEqual(Buffer.concat(await create().toArray()), bytes)
  const mapped = create().map(chunk => chunk.toString('hex'))
  assert.equal((await mapped.toArray()).join(''), bytes.toString('hex'))
  const filtered = create().filter(chunk => chunk.length > 0)
  assert.deepEqual(await collect(filtered), bytes)
  const parts = create().flatMap(chunk => [chunk.subarray(0, 1), chunk.subarray(1)])
  assert.deepEqual(await collect(parts), bytes)
  const first = await collect(create().take(1))
  assert.ok(first.length > 0)
  assert.deepEqual(first, bytes.subarray(0, first.length))
  const rest = await collect(create().drop(1))
  assert.ok(rest.length < bytes.length)
  assert.deepEqual(rest, bytes.subarray(bytes.length - rest.length))
  assert.equal(await create().every(chunk => Buffer.isBuffer(chunk)), true)
  assert.equal(await create().some(chunk => chunk[0] === bytes[0]), true)
  const found = await create().find(chunk => chunk.length > 0)
  assert.deepEqual(found, bytes.subarray(0, found.length))
  const visited = []
  await create().forEach(chunk => visited.push(chunk))
  assert.deepEqual(Buffer.concat(visited), bytes)
  assert.equal(await create().reduce((size, chunk) => size + chunk.length, 0), bytes.length)

  // 仅在默认模式验证实验接口的真实拒绝，不能把它记成可用的迭代入口。
  const source = new Type()
  assert.throws(() => source[Symbol.for('Stream.toAsyncStreamable')](), { code: 'ERR_STREAM_ITER_MISSING_FLAG' })
  assert.equal(source.destroyed, false)
  assert.equal(await source[Symbol.asyncDispose](), undefined)
  assert.equal(source.closed, true)
  assert.equal(source.errored.code, 'ABORT_ERR')
  const target = new Type()
  const expected = new Error('rejected listener')
  const reason = new Promise(resolve => target.once('error', resolve))
  target[Symbol.for('nodejs.rejection')](expected, 'data')
  assert.equal(await reason, expected)
  assert.equal(target.destroyed, true)
  return 'ok'
}

function operatorCase(spec) {
  const p = spec.name + '.prototype'
  return scenario(spec.method + '-operators', {
    call: [
      ...['iterator', 'toArray', 'map', 'filter', 'flatMap', 'take', 'drop', 'every', 'some', 'find', 'forEach', 'reduce']
        .map(key => p + '.' + key),
      p + '[Symbol.asyncIterator]', p + '[Symbol.asyncDispose]', p + '[Symbol.for("nodejs.rejection")]',
    ],
    error: [p + '[Symbol.for("Stream.toAsyncStreamable")]'],
  }, operators, spec)
}

// 通过每个编解码器路径取得流构造器和互操作入口，实际传输数据并确认背压状态、关闭与取消。
async function streamPaths(require, spec) {
  const assert = require('node:assert/strict')
  const { EventEmitter, once } = require('node:events')
  const Type = require('node:zlib')[spec.name]
  const input = Buffer.from(spec.fixture, 'base64')
  const source = new Type()
  const state = new Type.ReadableState({ highWaterMark: 31 }, source, true)
  assert.equal(state.highWaterMark, 31)
  const old = Type.getDefaultHighWaterMark(false)
  try {
    Type.setDefaultHighWaterMark(false, 1024)
    const test = new Type()
    assert.equal(test.readableHighWaterMark, 1024)
    assert.equal(test.writableHighWaterMark, 1024)
    test.destroy()
  } finally {
    Type.setDefaultHighWaterMark(false, old)
  }
  assert.equal(Type.getDefaultHighWaterMark(false), old)
  assert.equal(source.pause(), source)
  assert.equal(source.isPaused(), true)
  assert.equal(source.push(Buffer.from('bc')), true)
  assert.equal(source.unshift(Buffer.from('a')), true)
  assert.equal(source.setEncoding('utf8'), source)
  assert.equal(source.readableEncoding, 'utf8')
  assert.equal(source.read(3), 'abc')
  assert.equal(source.resume(), source)
  assert.equal(source.isPaused(), false)
  source.destroy()
  assert.equal(source.destroyed, true)

  const codec = new Type()
  const sink = new Type.PassThrough()
  assert.equal(codec.pipe(sink), sink)
  assert.equal(codec.unpipe(sink), codec)
  assert.equal(codec.listenerCount('data'), 0)
  const destination = new Type.PassThrough()
  codec.pipe(destination)
  const output = destination.toArray()
  codec.end(input)
  const expected = Buffer.concat(await output)
  assert.ok(expected.length > 0)
  assert.equal(sink.readableLength, 0)
  sink.destroy()

  const external = Type.toWeb(new Type())
  const wrapped = Type.fromWeb(external)
  const fromWeb = wrapped.toArray()
  wrapped.end(input)
  assert.deepEqual(Buffer.concat(await fromWeb), expected)
  const composed = Type.compose(new Type(), new Type.PassThrough())
  const transformed = composed.toArray()
  composed.end(input)
  assert.deepEqual(Buffer.concat(await transformed), expected)
  const copied = Type.from([input])
  assert.deepEqual(await copied.toArray(), [input])
  const [one, two] = Type.duplexPair()
  const received = two.toArray()
  one.end(input)
  assert.deepEqual(Buffer.concat(await received), input)
  two.end()
  one.resume()

  for (const kind of ['static', 'instance']) {
    const legacy = new EventEmitter()
    legacy.pause = legacy.resume = () => {}
    const stream = kind === 'static' ? Type.wrap(legacy) : new Type().wrap(legacy)
    legacy.emit('data', Buffer.from('wrapper'))
    assert.equal(stream.read().toString(), 'wrapper')
    legacy.emit('end')
    stream.destroy()
  }
  const controller = new AbortController()
  const abortable = new Type()
  assert.equal(Type.addAbortSignal(controller.signal, abortable), abortable)
  const cancelled = Type.promises.finished(abortable)
  controller.abort()
  await assert.rejects(cancelled, { code: 'ABORT_ERR' })
  const closed = new Type()
  const failure = once(closed, 'error')
  const signal = new Promise(resolve => closed.once('close', resolve))
  Type.destroy(closed)
  assert.equal((await failure)[0].code, 'ABORT_ERR')
  await signal
  assert.equal(closed.destroyed, true)
  return 'ok'
}

function streamPathCase(spec) {
  const { name } = spec
  return scenario(spec.method + '-streams', {
    constructor: [name + '.ReadableState'],
    getter: [name + '.promises'],
    call: [
      ...['getDefaultHighWaterMark', 'setDefaultHighWaterMark', 'toWeb', 'fromWeb', 'compose', 'from', 'duplexPair',
        'wrap', 'addAbortSignal', 'destroy'].map(k => name + '.' + k),
      ...['pause', 'isPaused', 'push', 'unshift', 'setEncoding', 'read', 'resume', 'destroy', 'pipe', 'unpipe', 'wrap']
        .map(k => name + '.prototype.' + k),
    ],
  }, streamPaths, spec)
}

// 先写后改参数，确认回调在刷新之后交付，输入保留在同一帧，调整压缩级别对输出确有影响。
async function changes(require, specs) {
  const assert = require('node:assert/strict')
  const z = require('node:zlib')
  const { finished } = require('node:stream/promises')
  for (const { name, fixture, original, decoder, encoding } of specs) {
    const stream = new z[name]()
    const input = Buffer.from(fixture, 'base64')
    const plain = Buffer.from(original, 'base64')
    const parts = []
    stream.on('data', chunk => parts.push(chunk))
    const done = finished(stream)
    function change(level, strategy = z.constants.Z_DEFAULT_STRATEGY) {
      return new Promise((resolve, reject) => {
        let returned = false
        stream.params(level, strategy, error => {
          if (!returned) reject(Error('Early params callback for ' + name))
          else if (error) reject(error)
          else resolve()
        })
        returned = true
      })
    }
    assert.throws(() => stream.params(12, 0, () => {}), { code: 'ERR_OUT_OF_RANGE' })
    let expected = plain
    if (name.startsWith('Brotli')) {
      stream.write(input)
      await change(5)
      assert.ok(Buffer.concat(parts).length > 0)
      stream.end()
    } else {
      await change(0)
      await change(0)
      if (encoding) {
        const block = Buffer.from(plain.toString().repeat(32))
        const before = Buffer.concat(parts).length
        stream.write(block)
        await change(9)
        const stored = Buffer.concat(parts).length
        if (name === 'Gzip') {
          assert.ok(stored - before < block.length / 2)
          stream.end(block)
          await done
          assert.ok(Buffer.concat(parts).length - stored < block.length / 2)
          expected = Buffer.concat([block, block])
        } else {
          assert.ok(stored - before >= block.length)
          stream.write(block)
          await change(9, z.constants.Z_HUFFMAN_ONLY)
          const matched = Buffer.concat(parts).length
          assert.ok(matched - stored < block.length / 2)
          stream.end(block)
          await done
          assert.ok(Buffer.concat(parts).length - matched > block.length / 3)
          expected = Buffer.concat([block, block, block])
        }
      } else {
        stream.write(input.subarray(0, 2))
        await change(9)
        stream.end(input.subarray(2))
      }
    }
    await done
    const output = Buffer.concat(parts)
    const actual = encoding ? await new Promise((resolve, reject) => {
      z[decoder](output, (error, value) => error ? reject(error) : resolve(value))
    }) : output
    assert.deepEqual(actual, expected)
  }
  return 'ok'
}

// 重置不会清空已消耗字节的累计计数。已输出的不完整 gzip 成员和 zstd 帧不能被静默丢弃。
async function resetFrames(require) {
  const assert = require('node:assert/strict')
  const z = require('node:zlib')
  const { finished } = require('node:stream/promises')
  for (const [name, unpack] of [
    ['DeflateRaw', 'inflateRaw'], ['BrotliCompress', 'brotliDecompress'], ['ZstdCompress', 'zstdDecompress'],
  ]) {
    const stream = new z[name]()
    const parts = []
    stream.on('data', chunk => parts.push(chunk))
    await new Promise(resolve => stream.write('first', resolve))
    assert.equal(parts.length, 0)
    stream.reset()
    assert.equal(stream.bytesWritten, 5)
    stream.end('second')
    await finished(stream)
    assert.equal(stream.bytesWritten, 11)
    const output = await new Promise((resolve, reject) => {
      z[unpack](Buffer.concat(parts), (error, value) => error ? reject(error) : resolve(value))
    })
    assert.equal(output.toString(), 'second')
  }
  for (const [name, errno] of [['Gzip', -2], ['ZstdCompress', 60]]) {
    const stream = new z[name]()
    const chunks = []
    stream.on('data', chunk => chunks.push(chunk))
    stream.write('hello')
    await new Promise(resolve => stream.flush(resolve))
    assert.ok(Buffer.concat(chunks).length > 0)
    const done = finished(stream)
    stream.reset()
    assert.equal(stream.destroyed, true)
    await assert.rejects(done, { code: 'ERR_ZLIB_INCOMPLETE_FRAME', errno })
  }

  const queued = new z.Deflate()
  queued.write('x')
  const failure = new Promise(resolve => queued.params(9, 0, resolve))
  queued.destroy()
  assert.equal((await failure).code, 'ERR_STREAM_DESTROYED')
  return 'ok'
}
