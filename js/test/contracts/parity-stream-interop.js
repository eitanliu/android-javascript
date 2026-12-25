const assert = require('node:assert/strict')
const { Readable, Writable, PassThrough, finished, pipeline } = require('node:stream')
const promises = require('node:stream/promises')
const { promisify } = require('node:util')

// Node 默认关闭实验批量迭代，协议探测不能消费普通流。
const protocol = Symbol.for('Stream.toAsyncStreamable')
const source = Readable.from(['intact'])
const method = Object.getOwnPropertyDescriptor(Readable.prototype, protocol)
assert.ok(method.enumerable && method.configurable && method.writable)
assert.equal(source[protocol].length, 0)
assert.throws(() => source[protocol](), {
  name: 'TypeError',
  code: 'ERR_STREAM_ITER_MISSING_FLAG',
  message: 'The stream/iter API requires the --experimental-stream-iter flag',
})
assert.equal(source.destroyed, false)
const items = []
for await (const item of source) items.push(item)
assert.deepEqual(items, ['intact'])

// 通过 promisify 仍取到公开的 Promise 接口，并等待最后一次异步写入。
const descriptor = Object.getOwnPropertyDescriptor(finished, promisify.custom)
assert.equal(typeof descriptor.get, 'function')
assert.equal(descriptor.set, undefined)
assert.equal(descriptor.enumerable, true)
assert.equal(descriptor.configurable, false)
assert.equal(Readable.finished, finished)
assert.equal(PassThrough.finished, finished)
assert.equal(finished.name, 'eos')
assert.equal(promises.finished.name, 'finished')
assert.equal(finished[promisify.custom], promises.finished)
assert.equal(promisify(finished), promises.finished)
assert.equal(promisify(pipeline), promises.pipeline)
let complete
const sink = new Writable({
  autoDestroy: false,
  write(chunk, encoding, done) {
    complete = done
  },
})
sink.end('payload')
assert.throws(() => promisify(finished)(sink, { cleanup: 'bad' }), { code: 'ERR_INVALID_ARG_TYPE' })
let settled = false
const pending = promisify(finished)(sink, { cleanup: true }).then(() => {
  settled = true
})
await new Promise(resolve => setImmediate(resolve))
assert.equal(settled, false)
complete()
await pending
assert.equal(sink.listenerCount('error'), 0)
assert.equal(sink.writableFinished, true)
assert.equal(sink.destroyed, false)
assert.equal(await sink[Symbol.asyncDispose](), undefined)
assert.equal(sink.closed, true)
assert.equal(sink.errored, null)

// 提前释放要发出取消和关闭事件。双工流按读取侧规则处理后续释放。
assert.equal(PassThrough.prototype[Symbol.asyncDispose], Readable.prototype[Symbol.asyncDispose])
for (const Type of [Readable, Writable, PassThrough]) {
  const stream = new Type()
  const events = []
  stream.on('error', error => events.push([error.name, error.code]))
  stream.on('finish', () => events.push('finish'))
  stream.on('close', () => events.push('close'))
  const disposal = stream[Symbol.asyncDispose]()
  assert.equal(stream.destroyed, true)
  assert.equal(await disposal, undefined)
  assert.deepEqual(events, [['AbortError', 'ABORT_ERR'], 'close'])
  assert.equal(stream.errored.message, 'The operation was aborted')
  if (Type === Writable) {
    assert.equal(await stream[Symbol.asyncDispose](), undefined)
  } else {
    await assert.rejects(stream[Symbol.asyncDispose](), error => error === stream.errored)
  }
  assert.equal(events.length, 2)
}

// 释放不能吞掉销毁回调产生的真实错误，也不能把提前关闭视作成功。
const failure = new Error('flush failed')
const failed = new Writable({
  destroy(error, done) {
    setImmediate(() => done(failure))
  },
})
await assert.rejects(failed[Symbol.asyncDispose](), error => error === failure)
const closed = new Writable()
closed.destroy()
await assert.rejects(closed[Symbol.asyncDispose](), { code: 'ERR_STREAM_PREMATURE_CLOSE' })

// 监听器的异步拒绝经流原有钩子触发销毁。多次拒绝只交付一次原始错误。
const { captureRejectionSymbol } = require('node:events')
for (const Type of [Readable, Writable, PassThrough]) {
  assert.throws(() => new Type({ captureRejections: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
  const target = new Type({ captureRejections: true })
  const rejection = new Error('listener failed')
  const errors = []
  target.on('error', error => errors.push(error))
  const closing = new Promise(resolve => target.once('close', resolve))
  target.on('item', async () => { throw rejection })
  target.emit('item')
  target.emit('item')
  assert.equal(target.destroyed, false)
  await closing
  assert.equal(target.destroyed, true)
  assert.equal(target.errored, rejection)
  assert.deepEqual(errors, [rejection])
}

// 工厂创建的流同样允许覆写拒绝钩子，事件参数与接收者保持不变。
const generated = Readable.from([], { captureRejections: true })
const captured = new Promise(resolve => {
  generated[captureRejectionSymbol] = function (reason, event, value) {
    resolve([this === generated, reason, event, value])
  }
})
generated.once('entry', async () => { throw failure })
generated.emit('entry', 41)
assert.deepEqual(await captured, [true, failure, 'entry', 41])
assert.equal(generated.destroyed, false)
generated.destroy()
'ok'
