const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Worker, setEnvironmentData } = require('node:worker_threads')
const { isMainThread, parentPort, workerData } = await import('node:worker_threads')
assert.ok(isMainThread)
assert.equal(parentPort, null)
assert.equal(workerData, null)
setEnvironmentData('number', 7)
const buffer = new Uint8Array([0, 3, 6, 0])
const data = { values: new Map([['a', buffer.subarray(1, 3)]]), buffer: buffer.buffer }
data.self = data
const trace = []
const thread = new Worker(`
  const { parentPort, workerData: d, threadId, isMainThread, getEnvironmentData } = require('node:worker_threads')
  const values = d.values.get('a')
  parentPort.once('message', input => {
    setTimeout(() => {
      parentPort.postMessage({
        id: threadId, main: isMainThread,
        same: d === d.self && values.buffer === d.buffer,
        answer: values[1] * getEnvironmentData('number'),
        input: input.value, big: input.big, bytes: values, argv: process.argv.at(-1), env: process.env.WORKER_SAMPLE,
      }, [d.buffer])
    }, 5)
  })
`, { eval: true, workerData: data, transferList: [buffer.buffer], argv: ['test'], env: { WORKER_SAMPLE: 'yes' } })
assert.equal(buffer.byteLength, 0)
const id = thread.threadId
assert.ok(id > 0)
thread.once('online', () => trace.push('online'))
thread.on('message', () => trace.push('message'))
const done = once(thread, 'exit')
const message = once(thread, 'message')
thread.postMessage({ value: '你好', big: 21n })
setEnvironmentData('number', 8)
const [result] = await message
assert.deepEqual(result, {
  id, main: false, same: true, answer: 42, input: '你好', big: 21n,
  bytes: new Uint8Array([3, 6]), argv: 'test', env: 'yes',
})
assert.deepEqual(await done, [0])
assert.deepEqual(trace, ['online', 'message'])
assert.equal(thread.threadId, -1)
assert.equal(await thread.terminate(), undefined)
const failed = new Worker('throw new TypeError("bad worker")', { eval: true })
const failure = new Promise(resolve => failed.once('error', resolve))
const status = new Promise(resolve => failed.once('exit', resolve))
const error = await failure
assert.equal(error.name, 'TypeError')
assert.equal(error.message, 'bad worker')
assert.equal(await status, 1)
const timer = new Worker('setTimeout(() => { throw Error("timer error") }, 10)', { eval: true })
const timerExit = new Promise(resolve => timer.once('exit', resolve))
assert.equal((await once(timer, 'error'))[0].message, 'timer error')
assert.equal(await timerExit, 1)
const original = new ArrayBuffer(8)
assert.throws(() => new Worker('', {
  eval: true, workerData: [original, () => {}], transferList: [original],
}), { name: 'DataCloneError' })
assert.equal(original.byteLength, 8)
const stopped = new Worker('process.exit(7)', { eval: true })
assert.deepEqual(await once(stopped, 'exit'), [7])
const active = new Worker('setInterval(() => {}, 1000)', { eval: true })
await once(active, 'online')
assert.equal(await active.terminate(), 1)
'ok'
