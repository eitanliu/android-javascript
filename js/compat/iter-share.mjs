import { streamIteratorFlag } from './protocol.mjs'

function sample(name, methods, run) {
  const id = 'behavior/iter-share-' + name
  const apis = methods.map(key => 'node:stream/iter.' + key)
  const iterVerificationTypes = Object.fromEntries(apis.map(path =>
    [path, path.endsWith('Protocol') ? 'value' : name === 'cancellation' ? 'error' : 'call']))
  return {
    id, filename: id + '.cjs', category: 'behavior', flags: [streamIteratorFlag],
    modules: ['node:stream/iter'], apis, iterVerificationTypes,
    source: 'return await (' + run.toString() + ')(require)',
  }
}

async function consumers(require) {
  const assert = require('node:assert/strict')
  const { share, Share, shareProtocol, shareSync, SyncShare, shareSyncProtocol } = require('node:stream/iter')
  for (const sync of [false, true]) {
    const create = sync ? shareSync : share
    const symbol = sync ? shareSyncProtocol : shareProtocol
    const iterator = sync ? Symbol.iterator : Symbol.asyncIterator
    const options = { budget: 16384 }
    const stream = create(['a', 'b', 'c'], options)
    const input = { [symbol](actual) { assert.equal(actual, options); return stream } }
    const load = sync ? SyncShare.fromSync : Share.from
    assert.equal(load(input, options), stream)
    assert.throws(() => load({ [symbol]() { return null } }), { code: 'ERR_INVALID_RETURN_VALUE' })
    assert.throws(() => create('input', { budget: 1000 }), { code: 'ERR_OUT_OF_RANGE' })
    const early = stream.pull()[iterator]()
    assert.equal(stream.consumerCount, 1)
    assert.equal((await early.return()).done, true)
    assert.equal(stream.consumerCount, 0)
    const active = stream.pull()[iterator]()
    const waiting = stream.pull()[iterator]()
    assert.equal(stream.consumerCount, 2)
    assert.equal((await active.next()).value[0][0], 97)
    await active.return()
    await waiting.return()
    const replay = stream.pull()[iterator]()
    const entries = await Promise.all([replay.next(), replay.next(), replay.next()])
    assert.deepEqual(entries.map(item => item.value[0][0]), [97, 98, 99])
    assert.equal((await replay.next()).done, true)
    assert.equal(stream.consumerCount, 0)
    stream[Symbol.dispose]()
  }
  return 'ok'
}

async function limits(require) {
  const assert = require('node:assert/strict')
  const { share, shareSync } = require('node:stream/iter')
  function* chunks() {
    for (let i = 0; i < 4; i++) {
      const bytes = new Uint8Array(16384)
      bytes[0] = i
      yield [bytes]
    }
  }
  for (const sync of [false, true]) {
    const create = sync ? shareSync : share
    const key = sync ? Symbol.iterator : Symbol.asyncIterator
    const stream = create(chunks(), { budget: 16384 })
    const fast = stream.pull()[key]()
    const slow = stream.pull()[key]()
    assert.equal((await fast.next()).value[0][0], 0)
    if (sync) assert.throws(() => fast.next(), { code: 'ERR_OUT_OF_RANGE' })
    else await assert.rejects(fast.next(), { code: 'ERR_OUT_OF_RANGE' })
    assert.equal(stream.consumerCount, 1)
    assert.equal((await fast.next()).done, true)
    for (let i = 0; i < 4; i++) assert.equal((await slow.next()).value[0][0], i)
    assert.equal((await slow.next()).done, true)
    const dropping = create(chunks(), { budget: 16384, backpressure: 'drop-oldest' })
    const ahead = dropping.pull()[key]()
    const behind = dropping.pull()[key]()
    for (let i = 0; i < 4; i++) assert.equal((await ahead.next()).value[0][0], i)
    assert.equal((await behind.next()).value[0][0], 3)
    dropping.cancel()
  }
  return 'ok'
}

async function cancellation(require) {
  const assert = require('node:assert/strict')
  const { share } = require('node:stream/iter')
  const reason = Error('cancel')
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  let reads = 0
  let returned = 0
  const source = {
    [Symbol.asyncIterator]() {
      return {
        next() { reads++; started.resolve(); return gate.promise },
        return() { returned++; return { done: true } },
      }
    },
  }
  const controller = new AbortController()
  const shared = share(source)
  const first = shared.pull({ signal: controller.signal })[Symbol.asyncIterator]()
  const second = shared.pull()[Symbol.asyncIterator]()
  const aborted = assert.rejects(first.next(), error => error === reason)
  const cancelled = assert.rejects(second.next(), error => error === false)
  await started.promise
  controller.abort(reason)
  await aborted
  assert.equal(shared.consumerCount, 1)
  shared.cancel(false)
  await cancelled
  gate.resolve({ done: false, value: [Uint8Array.of(1)] })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads, 1)
  assert.equal(returned, 1)
  assert.equal(shared.consumerCount, 0)
  return 'ok'
}

export function iterShareCases() {
  return [
    sample('consumers', ['share', 'shareSync', 'Share.from', 'SyncShare.fromSync', 'shareProtocol', 'shareSyncProtocol'], consumers),
    sample('limits', ['share', 'shareSync'], limits),
    sample('cancellation', ['share'], cancellation),
    sample('broadcast-fanout', ['broadcast', 'Broadcast.from', 'broadcastProtocol'], fanout),
    sample('broadcast-pending-writes', ['broadcast', 'ondrain'], pendingWrites),
    sample('broadcast-detachment', ['broadcast'], detachment),
  ]
}

async function fanout(require) {
  const assert = require('node:assert/strict')
  const { broadcast, Broadcast, broadcastProtocol } = require('node:stream/iter')
  const { writer, broadcast: channel } = broadcast()
  const early = channel.push(batch => batch)[Symbol.asyncIterator]()
  await early.return()
  assert.equal(channel.consumerCount, 0)
  const first = channel.push()[Symbol.asyncIterator]()
  const pending = first.next()
  const second = first.next()
  await writer.writev(['ab', '中文'])
  assert.equal(Buffer.concat((await pending).value).toString(), 'ab中文')
  assert.equal(writer.endSync(), 8)
  assert.equal((await second).done, true)
  assert.equal(await writer.end(), 8)
  writer.fail(Error('already closed'))
  assert.equal(writer.endSync(), 8)
  assert.equal(channel.consumerCount, 0)
  const pair = Broadcast.from(['one', 'two'])
  assert.equal(Broadcast.from({ [broadcastProtocol]: () => pair.broadcast }), pair.broadcast)
  const consume = async source => {
    const data = []
    for await (const chunks of source) data.push(...chunks)
    return Buffer.concat(data).toString()
  }
  assert.deepEqual(await Promise.all([consume(pair.broadcast.push()), consume(pair.broadcast.push())]), ['onetwo', 'onetwo'])
  return 'ok'
}

async function pendingWrites(require) {
  const assert = require('node:assert/strict')
  const { broadcast, ondrain } = require('node:stream/iter')
  const { writer, broadcast: channel } = broadcast({ budget: 16384, backpressure: 'unbounded' })
  const first = channel.push()[Symbol.asyncIterator]()
  const second = channel.push()[Symbol.asyncIterator]()
  assert.equal(writer.writeSync(new Uint8Array(16384)), true)
  assert.equal(writer.canWrite, false)
  const drained = ondrain(writer)
  const controller = new AbortController()
  const cancelled = writer.write('cancelled', { signal: controller.signal })
  const reason = Error('cancel write')
  const rejected = assert.rejects(cancelled, error => error === reason)
  const accepted = writer.write('next')
  controller.abort(reason)
  await rejected
  assert.equal((await first.next()).value[0].length, 16384)
  assert.equal(writer.canWrite, false)
  await second.return()
  await accepted
  assert.equal(await drained, true)
  const closing = writer.end()
  assert.equal(writer.canWrite, null)
  assert.equal(Buffer.concat((await first.next()).value).toString(), 'next')
  assert.equal((await first.next()).done, true)
  assert.equal(await closing, 16388)
  return 'ok'
}

async function detachment(require) {
  const assert = require('node:assert/strict')
  const { broadcast } = require('node:stream/iter')
  const { writer, broadcast: channel } = broadcast()
  for (let i = 0; i < 32; i++) {
    const iter = channel.push()[Symbol.asyncIterator]()
    const waiting = iter.next()
    await iter.return()
    assert.equal((await waiting).done, true)
  }
  assert.equal(channel.consumerCount, 0)
  const reader = channel.push()[Symbol.asyncIterator]()
  const waiting = reader.next()
  const reason = Error('abort producer')
  const rejected = assert.rejects(waiting, error => error === reason)
  writer.fail(reason)
  await rejected
  await assert.rejects(writer.end(), error => error === reason)
  assert.equal(channel.consumerCount, 0)
  return 'ok'
}
