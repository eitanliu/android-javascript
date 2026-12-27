// 两个导出都是包装函数。每次都从被测入口取得真实的转换流，避免从 Transform 原型推断行为。
export async function reporters(require, capture) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const { Transform, Stream, PassThrough } = require('node:stream')
  const api = require('node:test/reporters')
  const sample = { name: 'first', nesting: 0, testNumber: 1, details: { duration_ms: 1.5, type: 'test' } }
  const file = {
    path: '/work/item.js', lines: [{ line: 2, count: 0 }, { line: 1, count: 2 }],
    functions: [{ line: 1, name: 'read', count: 2 }], branches: [{ line: 2, count: 0 }],
    totalFunctionCount: 1, coveredFunctionCount: 1, totalBranchCount: 1, coveredBranchCount: 0,
    totalLineCount: 2, coveredLineCount: 1,
  }
  const coverage = { type: 'test:coverage', data: { summary: { workingDirectory: '/work', files: [file] } } }
  const expected = [
    'TN:', 'SF:item.js', 'FN:1,read', 'FNDA:2,read', 'FNF:1', 'FNH:1', 'BRDA:2,0,0,0',
    'BRF:1', 'BRH:0', 'DA:1,2', 'DA:2,0', 'LH:1', 'LF:2', 'end_of_record', '',
  ].join('\n')

  for (const name of ['spec', 'lcov']) {
    const spec = name === 'spec'
    const create = () => spec ? api.spec() : new api.lcov()
    const stream = create()
    const mark = capture('node:test/reporters.' + name, stream)
    assert.ok(stream instanceof Transform)
    assert.equal(stream instanceof api[name], false)
    assert.equal(stream.constructor.name, spec ? 'SpecReporter' : 'LcovReporter')

    // 数据状态按一次实际写入、解锁、读取、关闭的顺序核验。
    const initial = {
      allowHalfOpen: true, closed: false, destroyed: false, errored: null,
      readable: true, readableAborted: false, readableDidRead: false, readableEnded: false,
      readableEncoding: null, readableFlowing: null, readableLength: 0, readableObjectMode: false,
      writable: true, writableCorked: 0, writableEnded: false, writableFinished: false,
      writableLength: 0, writableNeedDrain: false, writableObjectMode: true,
    }
    for (const [key, value] of Object.entries(initial)) assert.equal(stream[key], value, key)
    for (const key of ['readableHighWaterMark', 'writableHighWaterMark']) {
      assert.ok(Number.isSafeInteger(stream[key]) && stream[key] > 0, key)
    }
    mark(...Object.keys(initial), 'readableHighWaterMark', 'writableHighWaterMark')

    const history = []
    const key = Symbol('private event')
    const first = () => history.push(1)
    const middle = () => history.push(2)
    const last = () => history.push(3)
    assert.equal(stream.setMaxListeners(12), stream)
    assert.equal(stream.getMaxListeners(), 12)
    assert.equal(stream.addListener(key, last), stream)
    assert.equal(stream.prependListener(key, middle), stream)
    assert.equal(stream.prependOnceListener(key, first), stream)
    assert.equal(stream.on(key, middle), stream)
    assert.equal(stream.once(key, last), stream)
    assert.ok(stream.eventNames().includes(key))
    assert.equal(stream.listenerCount(key), 5)
    assert.deepEqual(stream.listeners(key), [first, middle, last, middle, last])
    assert.equal(stream.rawListeners(key)[0].listener, first)
    assert.equal(stream.emit(key), true)
    assert.deepEqual(history, [1, 2, 3, 2, 3])
    assert.equal(stream.off(key, middle), stream)
    assert.equal(stream.removeListener(key, last), stream)
    assert.deepEqual(stream.listeners(key), [middle])
    assert.equal(stream.removeAllListeners(key), stream)
    assert.equal(stream.emit(key), false)
    mark('setMaxListeners', 'getMaxListeners', 'addListener', 'prependListener', 'prependOnceListener', 'on', 'once',
      'eventNames', 'listenerCount', 'listeners', 'rawListeners', 'emit', 'off', 'removeListener', 'removeAllListeners')

    assert.equal(stream.setEncoding('utf8'), stream)
    assert.equal(stream.readableEncoding, 'utf8')
    assert.equal(stream.setDefaultEncoding('utf8'), stream)
    assert.equal(stream.pause(), stream)
    assert.equal(stream.isPaused(), true)
    assert.equal(stream.readableFlowing, false)
    stream.cork()
    assert.equal(stream.writableCorked, 1)
    assert.equal(stream.write({ type: 'test:start', data: sample }), true)
    assert.equal(stream.writableLength, 1)
    stream.uncork()
    assert.equal(stream.writableCorked, 0)
    const closed = once(stream, 'close')
    assert.equal(stream.end(spec ? { type: 'test:pass', data: sample } : coverage), stream)
    assert.equal(stream.read(), spec ? '✔ first (1.5ms)\n' : expected)
    assert.equal(stream.readableDidRead, true)
    assert.equal(stream.resume(), stream)
    await closed
    assert.ok(stream.readableEnded && stream.writableEnded && stream.writableFinished)
    assert.ok(stream.closed && stream.destroyed)
    assert.equal(file.lines[0].line, 2)
    mark('setEncoding', 'setDefaultEncoding', 'pause', 'isPaused', 'cork', 'write', 'uncork', 'end', 'read', 'resume')

    // 读取辅助方法各用一条新的诊断或覆盖记录。不能把对中间流的操作计给原报告器。
    const event = spec ? { type: 'test:diagnostic', data: { message: 'detail', nesting: 0 } } : coverage
    const text = spec ? 'ℹ detail\n' : expected
    function source() {
      const report = create()
      report.setEncoding('utf8')
      report.end(event)
      return report
    }
    assert.deepEqual(await source().toArray(), [text])
    assert.deepEqual(await source().map(item => item.length).toArray(), [text.length])
    assert.deepEqual(await source().filter(item => item === text).toArray(), [text])
    assert.deepEqual(await source().flatMap(item => [item, 1]).toArray(), [text, 1])
    assert.deepEqual(await source().drop(1).toArray(), [])
    assert.deepEqual(await source().take(1).toArray(), [text])
    assert.equal(await source().some(item => item === text), true)
    assert.equal(await source().every(item => item.endsWith('\n')), true)
    assert.equal(await source().find(item => item === text), text)
    assert.equal(await source().reduce((total, item) => total + item.length, 0), text.length)
    const seen = []
    await source().forEach(item => seen.push(item))
    assert.deepEqual(seen, [text])
    mark('toArray', 'map', 'filter', 'flatMap', 'drop', 'take', 'some', 'every', 'find', 'reduce', 'forEach')
    for (const iterator of [source().iterator(), source()[Symbol.asyncIterator]()]) {
      assert.deepEqual(await iterator.next(), { value: text, done: false })
      assert.equal((await iterator.next()).done, true)
    }
    mark('iterator', '[Symbol.asyncIterator]')

    const piped = create()
    const sink = new PassThrough()
    const unused = new PassThrough()
    assert.equal(piped.pipe(unused), unused)
    assert.equal(piped.unpipe(unused), piped)
    assert.equal(piped.pipe(sink), sink)
    piped.end(event)
    assert.equal(Buffer.concat(await sink.toArray()).toString(), text)
    assert.equal(unused.readableLength, 0)
    unused.destroy()
    const composed = source().compose(async function* (items) {
      for await (const item of items) yield item.length
    })
    assert.deepEqual(await composed.toArray(), [text.length])
    mark('pipe', 'unpipe', 'compose')

    // 独立检查可读端的手动入队与旧流包装，不把手动插入的内容当作报告器格式化输出。
    const manual = create()
    assert.equal(manual.push(Buffer.from('b')), true)
    assert.equal(manual.unshift(Buffer.from('a')), true)
    assert.equal(manual.read().toString(), 'ab')
    const legacy = new Stream()
    assert.equal(manual.wrap(legacy), manual)
    legacy.emit('data', Buffer.from('wrapped'))
    assert.equal(manual.read().toString(), 'wrapped')
    legacy.emit('end')
    const done = once(manual, 'close')
    manual.destroy()
    await done
    assert.equal(manual.destroyed, true)
    const fresh = create()
    await fresh[Symbol.asyncDispose]()
    assert.equal(fresh.closed, true)
    mark('push', 'unshift', 'wrap', 'destroy', '[Symbol.asyncDispose]')
  }
}
