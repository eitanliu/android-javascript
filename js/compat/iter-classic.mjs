import { streamIteratorFlag } from './protocol.mjs'

// 按真实 Readable 读取批次和保留字节顺序。同步来源要在 read() 返回前交付。
async function readAdapters(require) {
  const assert = require('node:assert/strict')
  const { Readable } = require('node:stream')
  const api = require('node:stream/iter')
  const source = Readable.from(['a', Uint8Array.of(98)])
  const iter = api.fromReadable(source)
  assert.equal(api.fromReadable(source), iter)
  assert.equal(iter.stream, source)
  const collected = []
  for await (const batch of iter) {
    assert.ok(Array.isArray(batch) && batch.every(chunk => chunk instanceof Uint8Array))
    collected.push(...batch)
  }
  assert.equal(Buffer.concat(collected).toString(), 'ab')
  assert.throws(() => api.fromReadable({}), { code: 'ERR_INVALID_ARG_TYPE' })
  const sync = api.toReadableSync([[Buffer.from('x'), Uint8Array.of(121)], [], [Buffer.from('z')]], { highWaterMark: 1 })
  assert.ok(sync instanceof Readable)
  assert.equal(sync.readableObjectMode, false)
  assert.equal(sync.readableHighWaterMark, 1)
  assert.equal(sync.read(1).toString(), 'x')
  assert.equal(sync.read(1).toString(), 'y')
  assert.equal(sync.read(1).toString(), 'z')
  assert.equal(sync.read(), null)
  sync.destroy()
  async function* messages() {
    yield []
    yield [Uint8Array.of(65), Uint8Array.of(66)]
    yield [Buffer.from('C')]
  }
  const incoming = api.toReadable(messages(), { highWaterMark: 1 })
  assert.equal(incoming.readableObjectMode, false)
  const body = []
  for await (const bytes of incoming) body.push(bytes)
  assert.equal(Buffer.concat(body).toString(), 'ABC')
  assert.throws(() => api.toReadable([]), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => api.toReadableSync([], { highWaterMark: -1 }), { code: 'ERR_OUT_OF_RANGE' })
  const stopped = api.toReadable(messages(), { signal: AbortSignal.abort('stop') })
  await assert.rejects(stopped[Symbol.asyncIterator]().next(), { name: 'AbortError' })
  return 'ok'
}

// 缓冲区满后分别核对拒绝、丢弃和等待排空。等待不依赖固定延时。
async function writeAdapters(require) {
  const assert = require('node:assert/strict')
  const { Writable } = require('node:stream')
  const { fromWritable } = require('node:stream/iter')
  const output = []
  let release
  const stream = new Writable({
    highWaterMark: 1,
    write(chunk, encoding, done) {
      output.push(chunk.toString())
      release = done
    },
  })
  const writer = fromWritable(stream)
  assert.equal(fromWritable(stream, { backpressure: 'strict' }), writer)
  assert.throws(() => fromWritable(stream, { backpressure: 'drop-oldest' }), { code: 'ERR_INVALID_ARG_VALUE' })
  const drop = fromWritable(stream, { backpressure: 'drop-newest' })
  assert.notEqual(drop, writer)
  assert.equal(writer.writeSync('a'), false)
  assert.equal(writer.writevSync(['b']), false)
  assert.equal(writer.endSync(), -1)
  assert.throws(() => writer.writev([1]), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(stream.writableCorked, 0)
  await assert.rejects(writer.write(null), { code: 'ERR_INVALID_ARG_TYPE' })
  await writer.write('a')
  assert.equal(writer.canWrite, false)
  await assert.rejects(writer.write('b'), { code: 'ERR_INVALID_STATE' })
  await drop.writev(['c', 'd'])
  assert.deepEqual(output, ['a'])
  const drained = writer[Symbol.for('Stream.drainableProtocol')]()
  release()
  assert.equal(await drained, true)
  assert.equal(writer.canWrite, true)
  const queued = fromWritable(stream, { backpressure: 'unbounded' })
  let complete = false
  const pending = queued.write('中').then(() => { complete = true })
  await Promise.resolve()
  assert.equal(complete, false)
  release()
  await pending
  assert.equal(await queued.end(), 3)
  assert.equal(queued.canWrite, null)
  await assert.rejects(queued.write('late'), { code: 'ERR_STREAM_WRITE_AFTER_END' })
  assert.deepEqual(output, ['a', '中'])
  const blocked = fromWritable(new Writable({ highWaterMark: 1, write() {} }), { backpressure: 'unbounded' })
  const interrupted = blocked.write('data')
  blocked[Symbol.dispose]()
  await assert.rejects(interrupted, { name: 'AbortError' })
  return 'ok'
}

// 同步快速路径不能重放已接收数据。批量写、结束和销毁分别委托给对应的 Writer 方法。
async function writerStream(require) {
  const assert = require('node:assert/strict')
  const { Writable } = require('node:stream')
  const { finished } = require('node:stream/promises')
  const { toWritable } = require('node:stream/iter')
  const events = []
  const output = toWritable({
    writeSync(chunk) {
      events.push('sync:' + chunk)
      return false
    },
    async write(chunk) { events.push('write:' + chunk) },
    async writev(chunks) { events.push('batch:' + Buffer.concat(chunks)) },
    endSync() { return -1 },
    async end() { events.push('end') },
  })
  assert.ok(output instanceof Writable)
  assert.equal(output.writableHighWaterMark, Number.MAX_SAFE_INTEGER)
  const done = finished(output)
  await new Promise((resolve, reject) => output.write('a', err => err ? reject(err) : resolve()))
  output.cork()
  output.write('b')
  output.write('c')
  output.uncork()
  output.end()
  await done
  assert.deepEqual(events, ['sync:a', 'write:a', 'batch:bc', 'end'])
  const failure = new Error('write failed')
  let error
  const broken = toWritable({
    async write() { throw failure },
    fail(reason) { error = reason },
  })
  const failed = finished(broken)
  broken.end('bad')
  await assert.rejects(failed, reason => reason === failure)
  assert.equal(error, failure)
  assert.throws(() => toWritable({}), { code: 'ERR_INVALID_ARG_TYPE' })
  return 'ok'
}

export function iterClassicCases() {
  function sample(label, run, methods) {
    const id = 'behavior/iter-classic-' + label
    const apis = methods.map(key => 'node:stream/iter.' + key)
    return {
      id, filename: id + '.cjs', category: 'behavior', flags: [streamIteratorFlag],
      modules: ['node:stream/iter'], apis,
      iterVerificationTypes: Object.fromEntries(apis.map(path => [path, 'call'])),
      source: 'return await (' + run.toString() + ')(require)',
    }
  }
  return [
    sample('read', readAdapters, ['fromReadable', 'toReadable', 'toReadableSync']),
    sample('writer', writeAdapters, ['fromWritable']),
    sample('output', writerStream, ['toWritable']),
  ]
}
