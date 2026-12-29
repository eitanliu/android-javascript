import { streamIteratorFlag } from './protocol.mjs'

// 通过 ESM 取得 Stream。协议方法应按调用入口选择，并以提供方法的对象为接收者。
async function sources(require) {
  const assert = require('node:assert/strict')
  const { Stream } = await import('node:stream/iter')
  assert.ok(Object.isFrozen(Stream))
  assert.equal(Stream.toStreamable, Symbol.for('Stream.toStreamable'))
  assert.equal(Stream.toAsyncStreamable, Symbol.for('Stream.toAsyncStreamable'))
  const seen = []
  const source = {
    [Stream.toStreamable]() {
      assert.equal(this, source)
      seen.push('sync')
      return ['a', 'b']
    },
    async [Stream.toAsyncStreamable]() {
      assert.equal(this, source)
      seen.push('async')
      return ['中', Promise.resolve('文')]
    },
  }
  assert.equal(Stream.textSync(Stream.fromSync(source)), 'ab')
  assert.equal(await Stream.text(Stream.from(source)), '中文')
  assert.deepEqual(seen, ['sync', 'async'])
  const chunks = [Uint8Array.of(1, 2), Uint8Array.of(3)]
  const expected = Uint8Array.of(1, 2, 3)
  assert.deepEqual(Stream.bytesSync(chunks), expected)
  assert.deepEqual(await Stream.bytes(chunks), expected)
  assert.deepEqual(new Uint8Array(Stream.arrayBufferSync(chunks)), expected)
  assert.deepEqual(new Uint8Array(await Stream.arrayBuffer(chunks)), expected)
  assert.deepEqual(Stream.arraySync(chunks), chunks)
  assert.deepEqual(await Stream.array(chunks), chunks)
  assert.throws(() => Stream.bytesSync(chunks, { limit: 2 }), { code: 'ERR_OUT_OF_RANGE' })
  await assert.rejects(Stream.bytes(chunks, { limit: 2 }), { code: 'ERR_OUT_OF_RANGE' })
  return 'ok'
}

// 独立核对同步和异步阶段的逐批交付、结束标记、写入顺序与字节计数。
async function pipelines(require) {
  const assert = require('node:assert/strict')
  const { Stream } = require('node:stream/iter')
  const trace = []
  const record = stage => batch => trace.push([stage, batch === null ? null : Buffer.concat(batch).toString()])
  const transform = batch => batch ?? '!'
  const sync = Stream.pullSync('a', Stream.tapSync(record('sync')), transform)
  const first = []
  assert.equal(Stream.pipeToSync(sync, {
    writeSync(bytes) {
      first.push(bytes)
      return true
    },
    endSync() { return 0 },
  }), 2)
  assert.equal(Buffer.concat(first).toString(), 'a!')
  const asyncInput = Stream.pull('中', Stream.tap(record('async')), transform)
  const second = []
  assert.equal(await Stream.pipeTo(asyncInput, {
    async write(bytes) { second.push(bytes) },
    async end() { trace.push('closed') },
  }), 4)
  assert.equal(Buffer.concat(second).toString(), '中!')
  assert.deepEqual(trace, [['sync', 'a'], ['sync', null], ['async', '中'], ['async', null], 'closed'])
  const merged = []
  for await (const batch of Stream.merge('a', 'b')) merged.push(...batch)
  assert.equal(Buffer.concat(merged).toString().split('').sort().join(''), 'ab')
  return 'ok'
}

// 三个公开对象都通过各自工厂消费协议。以真实共享源和广播端点核对返回身份及消息内容。
async function sharing(require) {
  const assert = require('node:assert/strict')
  const { Stream, Broadcast, Share, SyncShare } = require('node:stream/iter')
  const options = { budget: 16384 }
  for (const [owner, method, symbol, shared] of [
    [Share, 'from', Stream.shareProtocol, Stream.share('ab')],
    [SyncShare, 'fromSync', Stream.shareSyncProtocol, Stream.shareSync('cd')],
  ]) {
    assert.equal(Object.getPrototypeOf(owner), null)
    const input = {
      [symbol](actual) {
        assert.equal(this, input)
        assert.equal(actual, options)
        return shared
      },
    }
    try {
      const accepted = owner[method](input, options)
      assert.equal(accepted, shared)
      const reader = accepted.pull()
      const data = []
      for await (const group of reader) data.push(...group)
      assert.equal(Buffer.concat(data).toString(), owner === Share ? 'ab' : 'cd')
    } finally {
      shared[Symbol.dispose]()
    }
  }
  assert.equal(Object.getPrototypeOf(Broadcast), null)
  const { broadcast, writer } = Stream.broadcast()
  const input = {
    [Stream.broadcastProtocol](actual) {
      assert.equal(this, input)
      assert.equal(actual, options)
      return broadcast
    },
  }
  const accepted = Broadcast.from(input, options)
  assert.equal(accepted, broadcast)
  const reader = accepted.push()[Symbol.asyncIterator]()
  const received = reader.next()
  await writer.write('ok')
  assert.equal(Buffer.concat((await received).value).toString(), 'ok')
  assert.equal(writer.endSync(), -1)
  const ending = writer.end()
  assert.equal((await reader.next()).done, true)
  assert.equal(await ending, 2)
  return 'ok'
}

export function iterNamespaceCases() {
  function sample(label, run, calls, values = '') {
    const id = 'behavior/iter-namespace-' + label
    const types = {}
    for (const key of calls.split(' ')) types['node:stream/iter.Stream.' + key] = 'call'
    for (const key of values.split(' ').filter(Boolean)) types['node:stream/iter.' + key] = 'value'
    return {
      id, filename: id + '.cjs', category: 'behavior', flags: [streamIteratorFlag],
      modules: ['node:stream/iter'], apis: Object.keys(types), iterVerificationTypes: types,
      source: 'return await (' + run.toString() + ')(require)',
    }
  }
  return [
    sample('sources', sources, 'from fromSync text textSync bytes bytesSync array arraySync arrayBuffer arrayBufferSync',
      'Stream Stream.toStreamable Stream.toAsyncStreamable'),
    sample('pipelines', pipelines, 'pull pullSync pipeTo pipeToSync tap tapSync merge'),
    sample('sharing', sharing, 'share shareSync broadcast',
      'Broadcast Share SyncShare Stream.broadcastProtocol Stream.shareProtocol Stream.shareSyncProtocol'),
  ]
}
