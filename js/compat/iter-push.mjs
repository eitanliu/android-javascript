// 同步失败不接收该块，异步重试只交付一次。结束要等到读取最后一批之后的 EOF。
async function pressure(api, assert) {
  const stream = api.push()
  const { writer } = stream
  const input = stream.readable[Symbol.asyncIterator]()
  const block = new Uint8Array(16384)
  assert.equal(writer.writeSync(block), true)
  assert.equal(writer.canWrite, false)
  assert.equal(writer.writevSync(['missed']), false)
  const order = []
  const waiting = writer.writev(['a', Uint8Array.of(98)]).then(() => order.push('write'))
  const drain = api.ondrain(writer).then(value => { assert.equal(value, true); order.push('drain') })
  await assert.rejects(writer.write('extra'), { name: 'RangeError', code: 'ERR_INVALID_STATE' })
  assert.deepEqual(order, [])
  assert.equal((await input.next()).value[0], block)
  await Promise.all([waiting, drain])
  assert.equal(writer.canWrite, true)
  assert.equal(writer.endSync(), -1)
  const end = writer.end().then(size => { order.push('end'); return size })
  assert.deepEqual((await input.next()).value.map(chunk => Array.from(chunk)), [[97], [98]])
  await Promise.resolve()
  assert.ok(!order.includes('end'))
  assert.equal((await input.next()).done, true)
  assert.equal(await end, 16386)
  assert.equal(writer.endSync(), 16386)
  assert.equal(writer.canWrite, null)
  assert.equal(api.ondrain(writer), null)
  assert.deepEqual(order, ['drain', 'write', 'end'])
  return order
}

async function dropping(api, assert) {
  const results = []
  for (const backpressure of ['drop-oldest', 'drop-newest']) {
    const { writer, readable } = api.push({ backpressure })
    const input = readable[Symbol.asyncIterator]()
    assert.equal(writer.writeSync(new Uint8Array(16384).fill(1)), true)
    const drained = api.ondrain(writer)
    assert.equal(writer.writeSync(new Uint8Array(16384).fill(2)), true)
    assert.equal(writer.canWrite, false)
    const chunk = (await input.next()).value[0]
    assert.equal(chunk[0], backpressure === 'drop-oldest' ? 2 : 1)
    assert.equal(await drained, true)
    results.push([chunk[0], await writer.end()])
    assert.equal((await input.next()).done, true)
  }
  const custom = {
    [api.drainableProtocol]() {
      assert.equal(this, custom)
      return Promise.resolve(9)
    },
  }
  assert.equal(await api.ondrain(custom), 9)
  assert.equal(api.ondrain({}), null)
  assert.deepEqual(results, [[2, 32768], [1, 32768]])
  return results
}

async function cancel(api, assert) {
  const { writer, readable } = api.push({ backpressure: 'unbounded' })
  const iterator = readable[Symbol.asyncIterator]()
  const signal = new AbortController()
  const reason = Error('stop')
  writer.writeSync(new Uint8Array(16384))
  const skip = writer.write('cancelled', { signal: signal.signal })
  const keep = writer.write('x')
  const last = writer.write('y')
  const ending = writer.end()
  signal.abort(reason)
  await assert.rejects(skip, error => error === reason)
  assert.equal((await iterator.next()).value[0].byteLength, 16384)
  await Promise.all([keep, last])
  assert.deepEqual((await iterator.next()).value.map(chunk => chunk[0]), [120, 121])
  assert.equal((await iterator.next()).done, true)
  assert.equal(await ending, 16386)
  const stream = api.push()
  const reader = stream.readable[Symbol.asyncIterator]()
  const read = reader.next()
  stream.writer.fail(false)
  await read.then(() => assert.fail('expected a failed read'), reason => assert.equal(reason, false))
  await stream.writer[Symbol.asyncDispose]()
  const transformed = api.push(batch => batch)
  await transformed.readable[Symbol.asyncIterator]().return()
  assert.equal(transformed.writer.canWrite, null)
  return 'ok'
}

async function paired(api, assert) {
  const [a, b] = api.duplex({ a: { budget: 32768 }, b: { backpressure: 'drop-newest' } })
  await a.writer.write('left')
  await b.writer.write('right')
  const input = a.readable[Symbol.asyncIterator]()
  assert.equal(Buffer.concat((await input.next()).value).toString(), 'right')
  let closed = false
  const closing = a.close()
  assert.equal(a.close(), closing)
  closing.then(() => { closed = true })
  await Promise.resolve()
  assert.equal(closed, false)
  assert.equal((await input.next()).done, true)
  await assert.rejects(b.writer.write('late'), { code: 'ERR_INVALID_STATE' })
  const chunks = []
  for await (const batch of b.readable) chunks.push(...batch)
  assert.equal(Buffer.concat(chunks).toString(), 'left')
  await closing
  assert.equal(closed, true)
  await b[Symbol.asyncDispose]()
  return 'ok'
}

export function iterPushCases() {
  return [
    ['pressure', pressure, ['push', 'ondrain']],
    ['drop', dropping, ['push', 'ondrain', 'drainableProtocol']],
    ['cancel', cancel, ['push']],
    ['duplex', paired, ['duplex']],
  ].map(([name, run, members]) => {
    const id = 'behavior/iter-push-' + name
    const iterVerificationTypes = Object.fromEntries(['node:stream/iter.', 'node:stream/iter.Stream.'].flatMap(
      prefix => members.map(key => [prefix + key, key === 'drainableProtocol' ? 'value' : 'call'])))
    const apis = Object.keys(iterVerificationTypes)
    return {
      id, category: 'behavior', filename: id + '.cjs', modules: ['node:stream/iter'],
      flags: ['--experimental-stream-iter'], apis, iterVerificationTypes,
      source: 'const iter = require("node:stream/iter")\nconst run = ' + run.toString() +
        '\nconst assert = require("node:assert/strict")\nreturn [await run(iter, assert), await run(iter.Stream, assert)]',
    }
  })
}
