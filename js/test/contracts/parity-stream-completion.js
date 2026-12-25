const assert = require('node:assert/strict')
const stream = require('node:stream')
const { finished } = require('node:stream/promises')

// 观察关闭不会占用流。先释放锁、再交给另一个读者消费，所有订阅者应当在同一终态完成。
const source = ReadableStream.from(['Pi ', '你好'])
const early = finished(source, { cleanup: true })
assert.equal(source.locked, false)
const reader = source.getReader()
assert.equal(stream.isReadable(source), true)
assert.equal(stream.isDisturbed(source), false)
const waiting = new Promise((resolve, reject) => {
  stream.finished(source, function (error) {
    if (error) reject(error)
    else resolve(this)
  })
})
assert.equal((await reader.read()).value, 'Pi ')
assert.equal(stream.Readable.isDisturbed(source), true)
reader.releaseLock()
assert.equal(await require('node:stream/consumers').text(source), '你好')
assert.equal(await waiting, source)
await early
await finished(source)
assert.equal(stream.isReadable(source), false)
assert.equal(stream.isErrored(source), false)

const sink = new WritableStream()
const writing = finished(sink)
assert.equal(sink.locked, false)
sink.getWriter().releaseLock()
const writer = sink.getWriter()
assert.equal(stream.isWritable(sink), true)
await writer.write('ok')
const late = finished(sink)
await writer.close()
await Promise.all([writing, late, finished(sink)])
assert.equal(stream.isWritable(sink), false)

// 取消 finished 只取消订阅，给流绑定中止信号才终止流本身。
for (const Type of [ReadableStream, WritableStream]) {
  const reason = new Error('stopped')
  const aborted = error => error.code === 'ABORT_ERR' && error.name === 'AbortError' && error.cause === reason
  const one = new Type()
  const observer = new AbortController()
  const interrupted = finished(one, { signal: observer.signal })
  observer.abort(reason)
  await assert.rejects(interrupted, aborted)
  assert.equal(stream.isErrored(one), false)
  if (Type === ReadableStream) await one.cancel()
  else await one.close()
  await finished(one)
  assert.equal(stream.isDisturbed(one), Type === ReadableStream)

  const controller = new AbortController()
  const other = new Type()
  assert.equal(stream.addAbortSignal(controller.signal, other), other)
  const pending = finished(other)
  controller.abort(reason)
  await assert.rejects(pending, aborted)
  assert.equal(stream.isErrored(other), true)
  await assert.rejects(finished(other), aborted)

  let fail
  const broken = new Type({ start(c) { fail = () => c.error(reason) } })
  const failure = finished(broken)
  fail()
  await assert.rejects(failure, error => error === reason)
  const past = new Type({ start(c) { c.error(reason) } })
  await assert.rejects(finished(past), error => error === reason)
}
'ok'
