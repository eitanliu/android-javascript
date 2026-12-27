const pairs = [
  ['Deflate', 'Inflate'], ['DeflateRaw', 'InflateRaw'], ['Gzip', 'Gunzip', 'Unzip'],
  ['BrotliCompress', 'BrotliDecompress'], ['ZstdCompress', 'ZstdDecompress'],
]

// 每种格式分别写入两块，按写回调和关闭时实际消费的输入计数，不要求两端的压缩结果逐字节相同。
async function codecs(require, pairs) {
  const assert = require('node:assert/strict')
  const zlib = require('node:zlib')
  const { once } = require('node:events')
  async function convert(name, bytes) {
    const stream = new zlib[name]()
    try {
      for (const key of ['shell', 'writableAborted', 'asIndexedPairs']) assert.equal(key in stream, false, name + '.' + key)
      assert.equal(Object.hasOwn(stream, 'bytesWritten'), true)
      assert.equal(stream.bytesWritten, 0)
      const chunks = []
      stream.on('data', chunk => chunks.push(chunk))
      const done = once(stream, 'close')
      await new Promise((resolve, reject) => {
        stream.write(bytes.subarray(0, 3), error => error ? reject(error) : resolve())
      })
      assert.equal(stream.bytesWritten, 3)
      stream.end(bytes.subarray(3))
      await done
      assert.equal(stream.bytesWritten, bytes.length)
      assert.ok(stream.destroyed && stream.readableEnded && stream.writableFinished)
      return Buffer.concat(chunks)
    } finally {
      stream.destroy()
    }
  }
  const plain = Buffer.from('流式数据'.repeat(219))
  for (const [encoder, ...decoders] of pairs) {
    const compressed = await convert(encoder, plain)
    for (const decoder of decoders) assert.deepEqual(await convert(decoder, compressed), plain)
    if (encoder === 'ZstdCompress') {
      const trailing = Buffer.concat([compressed, Buffer.of(255)])
      const decoded = zlib.zstdDecompressSync(trailing, { info: true })
      assert.deepEqual(decoded.buffer, plain)
      assert.equal(decoded.engine.bytesWritten, compressed.length)
      assert.throws(() => zlib.zstdDecompressSync(trailing, { rejectGarbageAfterEnd: true }), {
        code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END',
      })
    }
  }
  // 非法首段既不计入已消费字节，也不能把失败当成可写端正常结束。
  for (const [name, code, errno] of [
    ['BrotliDecompress', 'ERR__ERROR_FORMAT_PADDING_2', -15],
    ['ZstdDecompress', 'ZSTD_error_prefix_unknown', 10],
  ]) {
    const stream = new zlib[name]()
    const failure = once(stream, 'error')
    const closed = new Promise(resolve => stream.once('close', resolve))
    stream.end(Buffer.of(255))
    const [error] = await failure
    assert.equal(error.code, code)
    assert.equal(error.errno, errno)
    assert.equal(stream.bytesWritten, 0)
    await closed
    assert.equal(stream.writableFinished, false)
    assert.equal(stream.destroyed, true)
  }
  return 'ok'
}

// 可读与可写接口的类型交集不等于双工实例的运行时成员。
async function streams(require) {
  const assert = require('node:assert/strict')
  const stream = require('node:stream')
  const { once } = require('node:events')
  for (const Base of [stream, stream.Stream]) assert.equal('compose' in new Base(), false)
  const reader = stream.Readable.from(['a', 'b'])
  assert.equal('asIndexedPairs' in reader, false)
  assert.deepEqual(await reader.toArray(), ['a', 'b'])
  const writer = new stream.Writable({ write(chunk, encoding, done) { done() } })
  assert.equal('compose' in writer, false)
  assert.equal(writer.writableAborted, false)
  const failed = once(writer, 'error')
  const reason = new Error('stopped')
  writer.destroy(reason)
  assert.equal((await failed)[0], reason)
  assert.equal(writer.writableAborted, true)
  for (const Type of [stream.Duplex, stream.Transform, stream.PassThrough]) {
    const value = new Type({
      read() {},
      write(chunk, encoding, callback) { callback() },
      transform(chunk, encoding, callback) { callback(null, chunk) },
    })
    assert.equal('asIndexedPairs' in value, false)
    assert.equal('writableAborted' in value, false)
    const closed = once(value, 'close')
    value.destroy()
    await closed
    assert.equal(value.destroyed, true)
    assert.equal('writableAborted' in value, false)
  }
  return 'ok'
}

// 在原生临时目录和当前内存卷实际开关文件，核对实例和字节流。
async function files(require) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const { once } = require('node:events')
  const path = 'receivers.bin'
  const bytes = Buffer.from([0, 255, 10])
  const output = fs.createWriteStream(path)
  try {
    assert.ok(output instanceof fs.WriteStream)
    assert.equal('compose' in output, false)
    const closed = once(output, 'close')
    output.end(bytes)
    await closed
    assert.equal(output.bytesWritten, bytes.length)
    const input = fs.createReadStream(path)
    try {
      assert.ok(input instanceof fs.ReadStream)
      assert.equal('asIndexedPairs' in input, false)
      const done = once(input, 'close')
      const chunks = []
      input.on('data', chunk => chunks.push(chunk))
      await done
      assert.deepEqual(Buffer.concat(chunks), bytes)
    } finally {
      input.destroy()
    }
  } finally {
    output.destroy()
    await fs.promises.rm(path, { force: true })
  }
  return 'ok'
}

// 两个公开入口分别使用实际构造器。可用的 bind 来自 Function，未提供 AsyncResource 的实例方法。
async function webAndObservers(require) {
  const assert = require('node:assert/strict')
  for (const api of [globalThis, require('node:stream/web')]) {
    const encoder = new api.TextEncoderStream()
    const decoder = new api.TextDecoderStream()
    assert.equal(Symbol.toStringTag in encoder, false)
    assert.equal(Symbol.toStringTag in decoder, false)
    const reader = encoder.readable.pipeThrough(decoder).getReader()
    const writer = encoder.writable.getWriter()
    const result = reader.read()
    await writer.write('回环')
    assert.deepEqual(await result, { done: false, value: '回环' })
    await writer.close()
    assert.equal((await reader.read()).done, true)
    reader.releaseLock()
    writer.releaseLock()
  }
  for (const { PerformanceObserver, performance } of [globalThis, require('node:perf_hooks')]) {
    assert.equal(PerformanceObserver.bind, Function.prototype.bind)
    assert.equal(Object.hasOwn(PerformanceObserver, 'bind'), false)
    const observer = new PerformanceObserver(() => {})
    try {
      for (const key of ['asyncId', 'bind', 'emitDestroy', 'runInAsyncScope', 'triggerAsyncId']) {
        assert.equal(key in observer, false, key)
      }
      observer.observe({ type: 'mark' })
      const entry = performance.mark('receiver')
      assert.deepEqual(observer.takeRecords(), [entry])
    } finally {
      observer.disconnect()
      performance.clearMarks('receiver')
    }
  }
  return 'ok'
}

function sample(name, modules, run, absent, values = [], mode = 'default') {
  const id = 'behavior/stream-receivers-' + name
  const sourceVerificationTypes = Object.fromEntries([
    ...absent.map(key => [key, 'absent']), ...values.map(key => [key, 'value']),
  ])
  return {
    id, filename: id + '.cjs', category: 'behavior', mode, modules, verifiedApis: [],
    apis: Object.keys(sourceVerificationTypes), sourceVerificationTypes,
    source: 'return await (' + run + ')(require' + (run === codecs ? ', ' + JSON.stringify(pairs) : '') + ')',
  }
}

export function streamReceiverCases() {
  const names = pairs.flat().map(name => 'node:zlib.' + name + '.prototype.')
  const duplex = ['Duplex', 'Transform', 'PassThrough'].map(name => 'node:stream.' + name + '.prototype.')
  return [
    sample('codecs', ['node:zlib'], codecs,
      names.flatMap(name => ['asIndexedPairs', 'shell', 'writableAborted'].map(key => name + key)),
      names.map(name => name + 'bytesWritten')),
    sample('streams', ['node:stream'], streams, [
      'node:stream.prototype.compose', 'node:stream.Stream.prototype.compose', 'node:stream.Writable.prototype.compose',
      'node:stream.Readable.prototype.asIndexedPairs',
      ...duplex.flatMap(name => [name + 'asIndexedPairs', name + 'writableAborted']),
    ]),
    sample('files', ['node:fs'], files, [
      'node:fs.ReadStream.prototype.asIndexedPairs', 'node:fs.WriteStream.prototype.compose',
    ], [], 'memory'),
    sample('web', ['global', 'node:stream/web', 'node:perf_hooks'], webAndObservers, [
      ...['global', 'node:stream/web'].flatMap(module => ['TextEncoderStream', 'TextDecoderStream']
        .map(name => module + '.' + name + '.prototype[Symbol.toStringTag]')),
      ...['global', 'node:perf_hooks'].flatMap(module => ['asyncId', 'bind', 'emitDestroy', 'runInAsyncScope', 'triggerAsyncId']
        .map(key => module + '.PerformanceObserver.prototype.' + key)),
    ], ['global.PerformanceObserver.bind', 'node:perf_hooks.PerformanceObserver.bind']),
  ]
}
