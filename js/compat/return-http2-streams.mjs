// 客户端和服务端用内存双工流交换真实 HTTP/2 帧。不同消费方式各取一条新流，不借用普通 Duplex 的方法。
export async function collectHttp2Streams(require, capture) {
  const assert = require('node:assert/strict')
  const http2 = require('node:http2')
  const { once } = require('node:events')
  const { duplexPair, Duplex, Stream, PassThrough } = require('node:stream')
  const [a, b] = duplexPair()
  const server = http2.performServerHandshake(a)
  const client = http2.connect('http://objects.test', { createConnection: () => b })

  function listeners(stream, mark) {
    const key = Symbol('stream event')
    const calls = []
    const first = () => calls.push(1)
    const middle = () => calls.push(2)
    const last = () => calls.push(3)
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
    assert.deepEqual(calls, [1, 2, 3, 2, 3])
    assert.equal(stream.off(key, middle), stream)
    assert.equal(stream.removeListener(key, last), stream)
    assert.deepEqual(stream.listeners(key), [middle])
    assert.equal(stream.removeAllListeners(key), stream)
    assert.equal(stream.emit(key), false)
    mark('setMaxListeners', 'getMaxListeners', 'addListener', 'prependListener', 'prependOnceListener', 'on', 'once',
      'eventNames', 'listenerCount', 'listeners', 'rawListeners', 'emit', 'off', 'removeListener', 'removeAllListeners')
  }

  async function exchange(stream, peer, mark) {
    const initial = {
      allowHalfOpen: true, closed: false, destroyed: false, errored: null,
      readable: true, readableAborted: false, readableDidRead: false, readableEnded: false,
      readableEncoding: null, readableFlowing: null, readableLength: 0, readableObjectMode: false,
      writable: true, writableCorked: 0, writableEnded: false, writableFinished: false,
      writableLength: 0, writableNeedDrain: false, writableObjectMode: false,
    }
    for (const [key, value] of Object.entries(initial)) assert.equal(stream[key], value, key)
    for (const key of ['readableHighWaterMark', 'writableHighWaterMark']) {
      assert.ok(Number.isSafeInteger(stream[key]) && stream[key] > 0, key)
    }
    mark(...Object.keys(initial), 'readableHighWaterMark', 'writableHighWaterMark')
    assert.equal(stream.setEncoding('utf8'), stream)
    assert.equal(stream.readableEncoding, 'utf8')
    assert.equal(stream.setDefaultEncoding('utf8'), stream)
    assert.equal(stream.pause(), stream)
    assert.equal(stream.isPaused(), true)
    assert.equal(stream.readableFlowing, false)
    const closed = once(stream, 'close')
    const sent = peer.toArray()
    stream.cork()
    assert.equal(stream.writableCorked, 1)
    assert.equal(stream.write('ab'), true)
    assert.equal(stream.writableLength, 2)
    stream.uncork()
    assert.equal(stream.writableCorked, 0)
    assert.equal(stream.end('c'), stream)
    assert.equal(Buffer.concat(await sent).toString(), 'abc')
    const ready = once(stream, 'readable')
    peer.end('ok')
    await ready
    assert.equal(stream.read(), 'ok')
    assert.equal(stream.readableDidRead, true)
    assert.equal(stream.resume(), stream)
    await closed
    assert.ok(stream.readableEnded && stream.writableEnded && stream.writableFinished)
    assert.ok(stream.closed && stream.destroyed)
    mark('setEncoding', 'setDefaultEncoding', 'pause', 'isPaused', 'cork', 'write', 'uncork', 'end', 'read', 'resume')
  }

  try {
    for (const owner of ['Http2Stream', 'ClientHttp2Stream', 'ServerHttp2Stream']) {
      const serverSide = owner === 'ServerHttp2Stream'
      async function open() {
        const ready = once(server, 'stream')
        const request = client.request({ ':method': 'POST', ':path': '/duplex' })
        const [reply] = await ready
        const response = once(request, 'response')
        reply.respond({ ':status': 200 })
        await response
        const pair = serverSide ? [reply, request] : [request, reply]
        assert.ok(pair[0] instanceof Duplex)
        assert.equal(pair[0].constructor.name, serverSide ? 'ServerHttp2Stream' : 'ClientHttp2Stream')
        return pair
      }
      const [stream, peer] = await open()
      const mark = capture('node:http2.' + owner, stream)
      listeners(stream, mark)
      await exchange(stream, peer, mark)

      async function source() {
        const [input, output] = await open()
        input.setEncoding('utf8')
        output.resume()
        input.end()
        output.end('data')
        return input
      }
      assert.deepEqual(await (await source()).toArray(), ['data'])
      assert.deepEqual(await (await source()).map(item => item.length).toArray(), [4])
      assert.deepEqual(await (await source()).filter(item => item === 'data').toArray(), ['data'])
      assert.deepEqual(await (await source()).flatMap(item => [item, 1]).toArray(), ['data', 1])
      assert.deepEqual(await (await source()).drop(1).toArray(), [])
      assert.deepEqual(await (await source()).take(1).toArray(), ['data'])
      assert.equal(await (await source()).some(item => item === 'data'), true)
      assert.equal(await (await source()).every(item => item.length === 4), true)
      assert.equal(await (await source()).find(item => item === 'data'), 'data')
      assert.equal(await (await source()).reduce((total, item) => total + item.length, 0), 4)
      const seen = []
      await (await source()).forEach(item => seen.push(item))
      assert.deepEqual(seen, ['data'])
      mark('toArray', 'map', 'filter', 'flatMap', 'drop', 'take', 'some', 'every', 'find', 'reduce', 'forEach')
      for (const key of ['iterator', Symbol.asyncIterator]) {
        const iterator = (await source())[key]()
        assert.deepEqual(await iterator.next(), { value: 'data', done: false })
        assert.equal((await iterator.next()).done, true)
      }
      mark('iterator', '[Symbol.asyncIterator]')

      const piped = await source()
      const sink = new PassThrough()
      const unused = new PassThrough()
      assert.equal(piped.pipe(unused), unused)
      assert.equal(piped.unpipe(unused), piped)
      assert.equal(piped.pipe(sink), sink)
      assert.equal(Buffer.concat(await sink.toArray()).toString(), 'data')
      assert.equal(unused.readableLength, 0)
      unused.destroy()
      const composed = (await source()).compose(async function* (items) {
        for await (const item of items) yield item.length
      })
      assert.deepEqual(await composed.toArray(), [4])
      mark('pipe', 'unpipe', 'compose')

      // 单独验证手动入队和旧式流包装，不将这些内容视为对端传入的数据。
      const [manual] = await open()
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
      assert.ok(manual.destroyed)
      const [fresh] = await open()
      await fresh[Symbol.asyncDispose]()
      assert.ok(fresh.closed)
      mark('push', 'unshift', 'wrap', 'destroy', '[Symbol.asyncDispose]')
    }
  } finally {
    client.destroy()
    server.destroy()
    a.destroy()
    b.destroy()
  }
}
