// 只在 test.run() 返回的对象上核验。每轮使用独立文件并等前一轮退出，避免模块缓存和上下文互相影响。
export async function collectTestsStream(require, mark) {
  const assert = require('node:assert/strict')
  const { run } = require('node:test')
  const { once } = require('node:events')
  const { PassThrough, Stream } = require('node:stream')
  const fs = require('node:fs')
  const folder = fs.mkdtempSync('returned-stream-')
  let sequence = 0
  async function source() {
    await new Promise(resolve => setImmediate(resolve))
    const file = folder + '/case-' + sequence++ + '.cjs'
    fs.writeFileSync(file, "require('node:test').test('stream-case', () => {})")
    const stream = run({ files: [file], isolation: 'none' })
    const [summary] = await once(stream, 'test:summary')
    assert.equal(summary.success, true)
    assert.equal(summary.counts.passed, 1)
    return stream
  }

  try {
    // 空文件列表不会发现工作目录中的其他用例。手动入队的对象只用于验证读缓冲和包装行为。
    await new Promise(resolve => setImmediate(resolve))
    const stream = run({ files: [], isolation: 'none' })
    const initial = {
      closed: false, destroyed: false, errored: null, readable: true, readableAborted: false,
      readableDidRead: false, readableEnded: false, readableEncoding: null, readableFlowing: null,
      readableHighWaterMark: Number.MAX_SAFE_INTEGER, readableLength: 0, readableObjectMode: true,
    }
    for (const [key, value] of Object.entries(initial)) assert.equal(stream[key], value, key)
    mark(...Object.keys(initial))
    const history = []
    const key = Symbol('order')
    const first = () => history.push('first')
    const second = () => history.push('second')
    const last = () => history.push('last')
    assert.equal(stream.setMaxListeners(12), stream)
    assert.equal(stream.getMaxListeners(), 12)
    assert.equal(stream.addListener(key, last), stream)
    assert.equal(stream.prependListener(key, second), stream)
    assert.equal(stream.prependOnceListener(key, first), stream)
    assert.equal(stream.on(key, second), stream)
    assert.equal(stream.once(key, last), stream)
    assert.ok(stream.eventNames().includes(key))
    assert.equal(stream.listenerCount(key), 5)
    assert.deepEqual(stream.listeners(key), [first, second, last, second, last])
    assert.equal(stream.rawListeners(key)[0].listener, first)
    assert.equal(stream.emit(key), true)
    assert.deepEqual(history, ['first', 'second', 'last', 'second', 'last'])
    assert.equal(stream.off(key, second), stream)
    assert.equal(stream.removeListener(key, last), stream)
    assert.deepEqual(stream.listeners(key), [second])
    assert.equal(stream.removeAllListeners(key), stream)
    assert.equal(stream.emit(key), false)
    mark('addListener', 'emit', 'on', 'once', 'prependListener', 'prependOnceListener', 'removeListener', 'off',
      'removeAllListeners', 'setMaxListeners', 'getMaxListeners', 'listeners', 'rawListeners', 'listenerCount', 'eventNames')

    assert.equal(stream.pause(), stream)
    assert.equal(stream.isPaused(), true)
    assert.equal(stream.readableFlowing, false)
    const head = { index: 0 }
    const tail = { index: 1 }
    assert.equal(stream.push(tail), true)
    assert.equal(stream.unshift(head), true)
    assert.equal(stream.readableLength, 2)
    assert.equal(stream.read(), head)
    assert.equal(stream.read(), tail)
    assert.equal(stream.readableDidRead, true)
    const legacy = new Stream()
    assert.equal(stream.wrap(legacy), stream)
    legacy.emit('data', head)
    assert.equal(stream.read(), head)
    assert.equal(stream.setEncoding('utf8'), stream)
    assert.equal(stream.readableEncoding, 'utf8')
    assert.equal(stream.resume(), stream)
    assert.equal(stream.isPaused(), false)
    const closed = once(stream, 'close')
    assert.equal(stream.destroy(), stream)
    await closed
    assert.ok(stream.closed && stream.destroyed && stream.readableAborted)
    mark('pause', 'isPaused', 'push', 'unshift', 'read', 'wrap', 'setEncoding', 'resume', 'destroy')

    // 每个消费方法直接对独立测试流调用，断言原生测试事件，不把下游返回的流当作同一接收者。
    const passed = event => event.type === 'test:pass'
    const summary = event => event.type === 'test:summary'
    const complete = await source()
    const events = await complete.toArray()
    assert.ok(complete.readableEnded && complete.closed && !complete.readableAborted)
    assert.deepEqual(events.filter(passed).map(item => item.data.name), ['stream-case'])
    const types = events.map(item => item.type)
    assert.deepEqual(await (await source()).map(item => item.type).toArray(), types)
    const selected = await (await source()).filter(passed).toArray()
    assert.deepEqual(selected.map(item => item.data.name), ['stream-case'])
    const names = await (await source()).flatMap(item => passed(item) ? [item.data.name] : []).toArray()
    assert.deepEqual(names, ['stream-case'])
    const dropped = await (await source()).drop(1).toArray()
    assert.deepEqual(dropped.map(item => item.type), types.slice(1))
    const taken = await (await source()).take(2).toArray()
    assert.deepEqual(taken.map(item => item.type), types.slice(0, 2))
    assert.equal(await (await source()).some(summary), true)
    assert.equal(await (await source()).every(item => item.type.startsWith('test:')), true)
    assert.equal((await (await source()).find(summary)).data.success, true)
    assert.equal(await (await source()).reduce((sum, item) => sum + Number(passed(item)), 0), 1)
    const seen = []
    await (await source()).forEach(item => seen.push(item.type))
    assert.deepEqual(seen, types)
    mark('toArray', 'map', 'filter', 'flatMap', 'drop', 'take', 'some', 'every', 'find', 'reduce', 'forEach')

    const iterated = []
    for await (const item of (await source()).iterator()) iterated.push(item.type)
    assert.deepEqual(iterated, types)
    const input = await source()
    const sink = new PassThrough({ objectMode: true })
    const unused = new PassThrough({ objectMode: true })
    assert.equal(input.pipe(unused), unused)
    assert.equal(input.unpipe(unused), input)
    assert.equal(input.pipe(sink), sink)
    assert.deepEqual((await sink.toArray()).map(item => item.type), types)
    assert.equal(unused.readableLength, 0)
    unused.destroy()
    const composed = (await source()).compose(async function* (items) {
      for await (const item of items) if (passed(item)) yield item.data.name
    })
    assert.deepEqual(await composed.toArray(), ['stream-case'])
    mark('iterator', 'pipe', 'unpipe', 'compose')

    const cancelled = await source()
    await cancelled[Symbol.asyncDispose]()
    assert.equal(cancelled.closed, true)
    assert.equal(cancelled.readableAborted, true)
    assert.equal(cancelled.errored.code, 'ABORT_ERR')
    mark('[Symbol.asyncDispose]')
  } finally {
    fs.rmSync(folder, { recursive: true, force: true })
  }
}
