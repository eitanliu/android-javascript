import { streamIteratorFlag } from './protocol.mjs'

// 对照同一块内存中不同窗口的身份、UTF-8 编码、顶层分批以及协议选择顺序。
async function sources(require) {
  const assert = require('node:assert/strict')
  const { from, fromSync, text, textSync, toStreamable, toAsyncStreamable } = require('node:stream/iter')
  assert.equal(toStreamable, Symbol.for('Stream.toStreamable'))
  assert.equal(toAsyncStreamable, Symbol.for('Stream.toAsyncStreamable'))
  const views = Array.from({ length: 257 }, (_, index) => Uint8Array.of(index))
  const batches = [...fromSync(views)]
  assert.deepEqual(batches.map(batch => batch.length), [128, 128, 1])
  assert.equal(batches[1][0], views[128])
  const output = []
  for await (const batch of from(views)) output.push(batch.length)
  assert.deepEqual(output, [128, 128, 1])
  // 重复消费单一视图不应继承调用方对上一次外层数组的修改。
  for (const create of [fromSync, from]) {
    const repeated = create(views[1])
    const [first] = await Array.fromAsync(repeated)
    first.length = 0
    const [again] = await Array.fromAsync(repeated)
    assert.equal(again[0], views[1])
    const empty = []
    const done = create(empty)
    empty.push(views[0])
    assert.deepEqual(await Array.fromAsync(done), [])
    const chunks = [views[0]]
    chunks.every = null
    const original = create(chunks)
    chunks.pop()
    assert.equal((await Array.fromAsync(original))[0], chunks)
  }
  const region = new DataView(Uint8Array.of(0, 65, 66, 0).buffer, 1, 2)
  const [[bytes]] = fromSync(region)
  assert.equal(bytes.buffer, region.buffer)
  region.setUint8(0, 67)
  assert.equal(textSync(bytes), 'CB')
  const invoked = []
  const object = {
    [toStreamable]() {
      invoked.push('sync')
      return [['A', region], 'B']
    },
    async [toAsyncStreamable]() {
      invoked.push('async')
      return ['测', Promise.resolve('试')]
    },
  }
  assert.equal(textSync(fromSync(object)), 'ACBB')
  assert.equal(await text(from(object)), '测试')
  assert.deepEqual(invoked, ['sync', 'async'])
  async function* chunks() {
    yield ['A', [Promise.resolve('B')]]
    yield 'C'
  }
  assert.equal(await text(chunks()), 'ABC')
  await assert.rejects(text([chunks()]), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => fromSync(Promise.resolve('A')), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => from(null), { code: 'ERR_INVALID_ARG_TYPE' })
  return 'ok'
}

async function consumers(require) {
  const assert = require('node:assert/strict')
  const api = require('node:stream/iter')
  const bytes = Uint8Array.of(65, 66, 67)
  const view = bytes.subarray(1)
  for (const suffix of ['Sync', '']) {
    const read = api['bytes' + suffix]
    const buffer = api['arrayBuffer' + suffix]
    const chunks = api['array' + suffix]
    const text = api['text' + suffix]
    assert.equal(await read(bytes), bytes)
    assert.equal(await buffer(bytes), bytes.buffer)
    assert.equal((await chunks([view]))[0], view)
    assert.notEqual((await read(view)).buffer, bytes.buffer)
    assert.deepEqual(new Uint8Array(await buffer(view)), Uint8Array.of(66, 67))
    assert.equal(await text([Uint8Array.of(0xe4), Uint8Array.of(0xb8, 0xad)]), '中')
    assert.equal(await text(Uint8Array.of(65, 0, 66, 0), { encoding: 'utf-16le' }), 'AB')
    assert.equal(await text([], { limit: 0 }), '')
    assert.equal(await text('中', { limit: 3 }), '中')
    await assert.rejects(async () => read('中', { limit: 2 }), { code: 'ERR_OUT_OF_RANGE' })
    await assert.rejects(async () => chunks([], { encoding: 'unsupported-label' }), { code: 'ERR_INVALID_ARG_VALUE' })
    await assert.rejects(async () => text(Uint8Array.of(0xff)), TypeError)
  }
  return 'ok'
}

// 挂起源不得阻塞另一支的拉取或取消。中止后不继续消费，且各自只释放一次。
async function merging(require) {
  const assert = require('node:assert/strict')
  const { merge, text } = require('node:stream/iter')
  assert.equal(await text(merge()), '')
  assert.equal(await text(merge('one')), 'one')
  const pending = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const controller = new AbortController()
  let calls = 0
  let releases = 0
  const waiting = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          calls++
          return pending.promise
        },
        return() {
          releases++
          closed.resolve()
          return { done: true }
        },
      }
    },
  }
  const iterator = merge(waiting, 'ok', { signal: controller.signal })[Symbol.asyncIterator]()
  const batch = await iterator.next()
  assert.equal(await text(batch.value), 'ok')
  assert.equal(calls, 1)
  const reason = new Error('cancelled')
  const next = iterator.next()
  controller.abort(reason)
  await assert.rejects(next, failure => failure === reason)
  await closed.promise
  pending.resolve({ done: true })
  assert.equal(releases, 1)
  assert.equal((await iterator.next()).done, true)
  return 'ok'
}

export function iterSourceCases() {
  return [
    ['normalize', sources, 'from fromSync text textSync toStreamable toAsyncStreamable'],
    ['consumers', consumers, 'array arraySync arrayBuffer arrayBufferSync bytes bytesSync text textSync'],
    ['merge', merging, 'merge text'],
  ].map(([label, run, names]) => {
    const id = 'behavior/iter-source-' + label
    const apis = names.split(' ').map(key => 'node:stream/iter.' + key)
    return {
      id, filename: id + '.cjs', category: 'behavior', flags: [streamIteratorFlag],
      modules: ['node:stream/iter'], apis,
      iterVerificationTypes: Object.fromEntries(apis.map(path =>
        [path, /\.(?:toStreamable|toAsyncStreamable)$/.test(path) ? 'value' : 'call'])),
      source: 'return await (' + run.toString() + ')(require)',
    }
  })
}
