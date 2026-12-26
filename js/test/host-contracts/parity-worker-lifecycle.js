const assert = require('node:assert/strict')
const { Worker } = require('node:worker_threads')
const { once } = require('node:events')
const { channel } = require('node:diagnostics_channel')
const created = channel('worker_threads')

// 创建诊断在构造返回前发布，进程事件在下一轮触发。两者均要交付同一个真实线程对象。
for (const [name, expected] of [['  transport  ', 'transport'], ['  ', '']]) {
  const order = []
  const observed = []
  const publication = ({ worker }, key) => {
    observed.push(worker)
    order.push(key)
  }
  const started = worker => {
    observed.push(worker)
    order.push('worker')
  }
  const natural = name.trim() !== ''
  created.subscribe(publication)
  process.once('worker', started)
  let worker
  try {
    worker = new Worker(`
      const { parentPort, threadName, threadId, workerData } = require('node:worker_threads')
      const { performance } = require('node:perf_hooks')
      parentPort.on('message', () => {
        const sample = performance.eventLoopUtilization()
        parentPort.postMessage([threadName, threadId, sample.idle >= 0, sample.active >= 0])
        if (workerData) parentPort.close()
      })
    `, { name, eval: true, workerData: natural })
    order.push('constructed')
    assert.equal(worker.threadName, expected)
    assert.ok(worker.threadId > 0)
    const threadId = worker.threadId
    const exit = once(worker, 'exit')
    const message = once(worker, 'message')
    worker.on('message', () => order.push('message'))
    worker.on('messageerror', () => assert.fail('unexpected message error'))
    worker.on('online', () => order.push('online'))
    worker.on('exit', code => {
      order.push('exit')
      observed.push([
        code, worker.threadId, worker.threadName,
        worker.listenerCount('message'), worker.listenerCount('messageerror'), worker.listenerCount('online'),
      ])
    })
    // 原生启动通知与消息来自不同通道。明确就绪后再发请求，避免把竞态当成固定顺序。
    await once(worker, 'online')
    worker.postMessage('check')
    assert.deepEqual(await message, [[expected, threadId, true, true]])
    if (!natural) assert.equal(await worker[Symbol.asyncDispose](), undefined)
    const status = natural ? 0 : 1
    assert.deepEqual(await exit, [status])
    assert.deepEqual(order, ['worker_threads', 'constructed', 'worker', 'online', 'message', 'exit'])
    assert.equal(observed[0], worker)
    assert.equal(observed[1], worker)
    assert.deepEqual(observed[2], [status, -1, null, 0, 0, 1])
    assert.deepEqual(worker.eventNames(), [])
    assert.deepEqual(worker.resourceLimits, {})
    assert.equal(await worker.terminate(), undefined)
  } finally {
    process.off('worker', started)
    created.unsubscribe(publication)
    await worker?.terminate()
  }
}
'ok'
