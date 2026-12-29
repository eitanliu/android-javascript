import zlib from 'node:zlib'
import { streamIteratorFlag } from './protocol.mjs'

// 默认不允许批量协议，运行时改写公开参数数组也不能启用它。
async function disabled(require) {
  const assert = require('node:assert/strict')
  const { Readable } = require('node:stream')
  const source = Readable.from(['x'])
  const flag = '--experimental-stream-iter'
  assert.equal(process.execArgv.includes(flag), false)
  process.execArgv.push(flag)
  try {
    assert.throws(() => source[Symbol.for('Stream.toAsyncStreamable')](), { code: 'ERR_STREAM_ITER_MISSING_FLAG' })
    assert.equal(source.destroyed, false)
  } finally {
    process.execArgv.pop()
    source.destroy()
  }
  return 'ok'
}

async function readableBatches(require) {
  const assert = require('node:assert/strict')
  const { Readable, Duplex, Transform, PassThrough } = require('node:stream')
  const key = Symbol.for('Stream.toAsyncStreamable')
  assert.equal(process.execArgv.filter(flag => flag === '--experimental-stream-iter').length, 1)
  const duplex = new Duplex({ read() {}, write(chunk, encoding, callback) { this.push(chunk); callback() } })
  const transform = new Transform({ transform(chunk, encoding, callback) { callback(null, chunk) } })
  const simple = new Readable({ read() {} })
  for (const source of [simple, duplex, transform, new PassThrough()]) {
    if (source === simple) {
      source.push('a')
      source.push('b')
      source.push(null)
    } else {
      source.write('a')
      source.end('b')
      if (source === duplex) source.push(null)
    }
    const iterator = source[key]()
    assert.equal(iterator.stream, source)
    assert.equal(iterator[Symbol.asyncIterator](), iterator)
    const chunks = []
    for await (const batch of iterator) {
      assert.ok(Array.isArray(batch) && batch.length > 0)
      assert.ok(batch.every(value => Buffer.isBuffer(value)))
      chunks.push(...batch)
    }
    assert.equal(Buffer.concat(chunks).toString(), 'ab')
    assert.equal(source.readableEnded, true)
  }
  const source = new Readable({ objectMode: true, read() {} })
  const same = Uint8Array.of(7)
  source.push('a')
  source.push([same, new DataView(Uint8Array.of(0, 9, 8).buffer, 1, 1)])
  source.push({ async *[Symbol.asyncIterator]() { yield 'b' } })
  source.push({ [key]() { return ['c'] } })
  source.push(null)
  const iterator = source[key]()
  const batch = (await iterator.next()).value
  assert.equal(batch[1], same)
  assert.deepEqual(batch.map(chunk => [...chunk]), [[97], [7], [9], [98], [99]])
  assert.equal((await iterator.next()).done, true)
  const encoded = Readable.from([Buffer.from('中文')], { objectMode: false }).setEncoding('utf8')
  for await (const bytes of encoded[key]()) {
    assert.equal(Buffer.isBuffer(bytes[0]), false)
    assert.equal(Buffer.concat(bytes).toString(), '中文')
  }
  const grouped = []
  for await (const group of Readable.from(['a', 'b'])[key]()) grouped.push(group.map(bytes => [...bytes]))
  assert.deepEqual(grouped, [[[97]], [[98]]])
  const cancelled = new Readable({ read() {} })
  cancelled.push('x')
  const active = cancelled[key]()
  assert.equal((await active.next()).done, false)
  assert.deepEqual(await active.return('stop'), { done: true, value: 'stop' })
  assert.equal(cancelled.destroyed, true)
  assert.equal(cancelled.errored.code, 'ABORT_ERR')
  const broken = new Readable({ read() { this.destroy(new Error('read failure')) } })
  await assert.rejects(broken[key]().next(), /read failure/)
  const invalid = Readable.from([42])
  await assert.rejects(invalid[key]().next(), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(invalid.destroyed, true)
  return 'ok'
}

async function fileBatches(require) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const key = Symbol.for('Stream.toAsyncStreamable')
  const name = 'batch.txt'
  fs.writeFileSync(name, 'abcde')
  try {
    for (const Type of [fs.ReadStream, fs.FileReadStream]) {
      const input = new Type(name, { highWaterMark: 2 })
      const bytes = []
      for await (const batch of input[key]()) {
        assert.ok(batch.every(chunk => chunk instanceof Uint8Array))
        bytes.push(...batch)
      }
      assert.equal(Buffer.concat(bytes).toString(), 'abcde')
      assert.equal(input.bytesRead, 5)
    }
  } finally {
    fs.unlinkSync(name)
  }
  return 'ok'
}

async function compressionBatches(require, options) {
  const assert = require('node:assert/strict')
  const codecs = require('node:zlib')
  for (const { type, data, decoder } of options) {
    const source = new codecs[type]()
    source.end(Buffer.from(data, 'base64'))
    const chunks = []
    for await (const batch of source[Symbol.for('Stream.toAsyncStreamable')]()) {
      assert.ok(batch.every(chunk => chunk instanceof Uint8Array))
      chunks.push(...batch)
    }
    const result = Buffer.concat(chunks)
    const decoded = decoder ? await new Promise((resolve, reject) => {
      codecs[decoder](result, (error, output) => error ? reject(error) : resolve(output))
    }) : result
    assert.equal(decoded.toString(), 'batch/测试', type)
  }
  return 'ok'
}

function sample(label, run, owners, options, mode = 'default') {
  const id = 'behavior/review-iter-' + label
  const apis = owners.map(owner => 'node:' + owner + '.prototype[Symbol.for("Stream.toAsyncStreamable")]')
  const modules = [...new Set(apis.map(path => path.split('.')[0]))]
  const enabled = run !== disabled
  return {
    id, filename: id + '.cjs', category: 'behavior', mode, modules, apis,
    ...(enabled ? { flags: [streamIteratorFlag] } : {}),
    verifiedApis: apis, verificationTypes: Object.fromEntries(apis.map(path => [path, enabled ? 'call' : 'error'])),
    source: 'return await (' + run.toString() + ')(require, ' + JSON.stringify(options) + ')',
  }
}

export function iteratorReviewCases() {
  const data = Buffer.from('batch/测试')
  const options = []
  for (const [encoder, decoder] of [
    ['Deflate', 'Inflate'], ['Gzip', 'Gunzip'], ['DeflateRaw', 'InflateRaw'],
    ['BrotliCompress', 'BrotliDecompress'], ['ZstdCompress', 'ZstdDecompress'],
  ]) {
    const method = name => name[0].toLowerCase() + name.slice(1)
    const encoded = zlib[method(encoder) + 'Sync'](data).toString('base64')
    options.push({ type: encoder, data: data.toString('base64'), decoder: method(decoder) })
    options.push({ type: decoder, data: encoded })
    if (decoder === 'Gunzip') options.push({ type: 'Unzip', data: encoded })
  }
  return [
    sample('disabled', disabled, ['stream.Readable']),
    sample('readable', readableBatches, ['stream.Readable', 'stream.Duplex', 'stream.Transform', 'stream.PassThrough']),
    sample('files', fileBatches, ['fs.ReadStream', 'fs.FileReadStream'], undefined, 'memory'),
    sample('compression', compressionBatches, options.map(item => 'zlib.' + item.type), options),
    sample('protocols', protocolBatches, [
      'net.Socket', 'net.Stream', 'tls.TLSSocket', 'http.IncomingMessage', 'http2.Http2ServerRequest',
    ]),
    sample('transforms', transformBatches, ['crypto.Hash', 'crypto.Hmac', 'crypto.Cipheriv', 'crypto.Decipheriv']),
    sample('terminal', terminalBatches, ['tty.ReadStream', 'tty.WriteStream'], undefined, 'pty'),
  ]
}

// TCP 和 TLS 只消费未连接实例中入队的数据。HTTP/2 的连接由内存双工流对提供。
async function protocolBatches(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const { duplexPair } = require('node:stream')
  const net = require('node:net')
  const { TLSSocket } = require('node:tls')
  const { IncomingMessage } = require('node:http')
  const http2 = require('node:http2')
  async function read(source) {
    const bytes = []
    for await (const batch of source[Symbol.for('Stream.toAsyncStreamable')]()) {
      assert.ok(batch.every(chunk => chunk instanceof Uint8Array))
      bytes.push(...batch)
    }
    return Buffer.concat(bytes).toString()
  }
  for (const Type of [net.Socket, net.Stream, TLSSocket, IncomingMessage]) {
    const source = Type === IncomingMessage ? new Type(null) : new Type()
    try {
      source.push('local')
      source.push(' frame')
      source.push(null)
      assert.equal(await read(source), 'local frame')
    } finally {
      source.destroy()
    }
  }
  const [clientSide, serverSide] = duplexPair()
  const server = http2.performServerHandshake(serverSide)
  const client = http2.connect('http://unit.invalid', { createConnection: () => clientSide })
  try {
    const incoming = once(server, 'stream')
    const outgoing = client.request({ ':method': 'POST', ':path': '/' })
    outgoing.end('frame')
    const [stream, headers] = await incoming
    const request = new http2.Http2ServerRequest(stream, headers, {}, [])
    assert.equal(await read(request), 'frame')
    const done = once(outgoing, 'end')
    outgoing.resume()
    stream.respond({ ':status': 204 })
    stream.end()
    await done
  } finally {
    client.destroy()
    server.destroy()
  }
  return 'ok'
}

// 只对脚本自建的短样本检查标准变换流与普通调用产生的结果是否一致。
async function transformBatches(require) {
  const assert = require('node:assert/strict')
  const api = require('node:crypto')
  const input = Buffer.from('batch stream')
  const key = api.randomBytes(16)
  const nonce = api.randomBytes(12)
  async function read(source, chunk) {
    const bytes = []
    source.end(chunk)
    for await (const batch of source[Symbol.for('Stream.toAsyncStreamable')]()) {
      assert.ok(batch.every(value => value instanceof Uint8Array))
      bytes.push(...batch)
    }
    return Buffer.concat(bytes)
  }
  const hash = api.createHash('sha256')
  assert.ok(hash instanceof api.Hash)
  assert.deepEqual(await read(hash, input), api.createHash('sha256').update(input).digest())
  const mac = api.createHmac('sha256', key)
  assert.ok(mac instanceof api.Hmac)
  assert.deepEqual(await read(mac, input), api.createHmac('sha256', key).update(input).digest())
  const encoder = api.createCipheriv('aes-128-gcm', key, nonce)
  const decoder = api.createDecipheriv('aes-128-gcm', key, nonce)
  assert.ok(encoder instanceof api.Cipheriv)
  assert.ok(decoder instanceof api.Decipheriv)
  const encoded = await read(encoder, input)
  decoder.setAuthTag(encoder.getAuthTag())
  assert.deepEqual(await read(decoder, encoded), input)
  return 'ok'
}

// 新建的伪终端两端都能收发。只读对端发出的单字节，不访问标准流或用户终端。
async function terminalBatches(require) {
  const assert = require('node:assert/strict')
  const tty = require('node:tty')
  const master = Number(process.env.TEST_PTY_MASTER ?? 65536)
  const slave = Number(process.env.TEST_PTY_SLAVE ?? 65537)
  const reader = new tty.ReadStream(slave)
  const writer = new tty.WriteStream(master)
  const iterators = []
  try {
    reader.setRawMode('io')
    for (const [source, target, symbol] of [[writer, reader, 'a'], [reader, writer, 'b']]) {
      const iterator = target[Symbol.for('Stream.toAsyncStreamable')]()
      iterators.push(iterator)
      const pending = iterator.next()
      await new Promise((resolve, reject) => source.write(symbol, error => error ? reject(error) : resolve()))
      const item = await pending
      assert.equal(item.done, false)
      assert.equal(Buffer.concat(item.value).toString(), symbol)
    }
    for (const iterator of iterators) assert.equal((await iterator.return()).done, true)
  } finally {
    reader.destroy()
    writer.destroy()
  }
  return 'ok'
}
