const assert = require('node:assert/strict')
const stream = require('node:stream')
const consumers = require('node:stream/consumers')
assert.equal(stream, stream.Stream)
assert.equal(stream.promises, require('node:stream/promises'))
const initial = stream.getDefaultHighWaterMark(true)
try {
  stream.setDefaultHighWaterMark(true, 5)
  assert.equal(new stream.PassThrough({ objectMode: true }).readableHighWaterMark, 5)
} finally {
  stream.setDefaultHighWaterMark(true, initial)
}
const [a, b] = stream.duplexPair()
assert.equal(stream.isWritable(a), true)
const left = consumers.text(a)
const right = consumers.bytes(b)
a.end('hello')
b.end('world')
assert.equal(await left, 'world')
assert.equal(Buffer.from(await right).toString(), 'hello')
const out = new stream.PassThrough()
const done = stream.promises.finished(out)
out.resume()
out.end('ok')
await done
assert.equal(stream.isDestroyed(out), true)
const sequence = []
const manual = new stream.Writable({
  autoDestroy: false,
  write(chunk, encoding, callback) {
    setTimeout(() => {
      sequence.push(chunk.toString())
      callback()
    }, 5)
  },
})
manual.once('finish', () => sequence.push('finish'))
manual.end('data')
await stream.promises.finished(manual)
sequence.push('resolved')
assert.deepStrictEqual(sequence, ['data', 'finish', 'resolved'])
manual.destroy()
'ok'
