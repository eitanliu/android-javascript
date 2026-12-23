const assert = require('assert').strict
const events = require('events')
const emitter = new events.EventEmitter()
const fired = events.once(emitter, 'ready')
emitter.emit('ready', 42)
assert.deepEqual(await fired, [42])
const stream = require('stream')
const consumers = require('node:stream/consumers')
const { pipeline, finished } = require('node:stream/promises')
const bytes = Buffer.from('汉字')
assert.equal(await consumers.text(stream.Readable.from([bytes.subarray(0, 2), bytes.subarray(2)])), '汉字')
assert.deepEqual(await consumers.json(stream.Readable.from(['{"n":', '42}'])), { n: 42 })
const output = new stream.PassThrough()
const result = consumers.buffer(output)
await pipeline(stream.Readable.from(['a', 'b']), new stream.Transform({
  transform(chunk, encoding, next) {
    next(null, chunk.toString().toUpperCase())
  },
}), output)
assert.equal((await result).toString(), 'AB')
await finished(output)
const web = stream.Readable.toWeb(stream.Readable.from([Buffer.from('text')]))
assert.ok(web instanceof require('stream/web').ReadableStream)
const blob = await consumers.blob(stream.Readable.fromWeb(web))
assert.equal(await blob.text(), 'text')
const timers = require('timers/promises')
assert.equal(timers, require('timers').promises)
assert.equal(await timers.setImmediate(42), 42)
const ctrl = new AbortController()
const task = timers.setTimeout(5000, null, { signal: ctrl.signal })
ctrl.abort()
await assert.rejects(task, { name: 'AbortError' })
let sum = 0
for await (const n of timers.setInterval(1, 21)) {
  sum += n
  if (sum === 42) break
}
assert.equal(sum, 42)
'ok'
