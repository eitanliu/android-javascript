const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Worker } = require('node:worker_threads')
const inspector = require('node:inspector')

// 主线程不能连接自身，即使已有本地连接也优先报告非 Worker。
for (const { Session } of [inspector, require('node:inspector/promises')]) {
  const client = new Session()
  assert.throws(() => client.connectToMainThread(), { code: 'ERR_INSPECTOR_NOT_WORKER' })
  client.connect()
  try {
    assert.throws(() => client.connectToMainThread(), { code: 'ERR_INSPECTOR_NOT_WORKER' })
  } finally {
    client.disconnect()
  }
}

const source = `
  const assert = require('node:assert/strict')
  const { parentPort } = require('node:worker_threads')
  const { Session } = require('node:inspector')
  const { Session: PromiseSession } = require('node:inspector/promises')
  globalThis.inspectorWorkerFixture = { count: -1 }
  const client = new Session()
  const asyncClient = new PromiseSession()
  const command = (method, params) => new Promise((resolve, reject) => {
    client.post(method, params, (error, result) => error ? reject(error) : resolve(result))
  })
  async function check() {
    assert.equal(client.connectToMainThread(), undefined)
    assert.throws(() => client.connectToMainThread(), { code: 'ERR_INSPECTOR_ALREADY_CONNECTED' })
    assert.throws(() => client.connect(), { code: 'ERR_INSPECTOR_ALREADY_CONNECTED' })
    const order = []
    let created
    client.once('Runtime.executionContextCreated', message => {
      created = message
      order.push('specific')
    })
    client.on('inspectorNotification', message => {
      if (message === created) order.push('generic')
    })
    const enabled = new Promise((resolve, reject) => {
      client.post('Runtime.enable', error => {
        order.push('reply')
        if (error) reject(error)
        else resolve()
      })
    })
    order.push('returned')
    await enabled
    assert.deepEqual(order, ['returned', 'specific', 'generic', 'reply'])
    const notices = []
    client.on('Runtime.consoleAPICalled', ({ params }) => {
      if (params.args[0]?.value === 'worker-inspector-test') notices.push(params.args[1].value)
    })
    await command('Console.enable')
    const logs = []
    client.on('Console.messageAdded', ({ params }) => {
      if (params.message.text.startsWith('worker-inspector-test')) logs.push(params.message.text)
    })
    // 无回调的消息同样参与握手后的发送顺序，后一个请求必须观察到前一个请求的写入。
    client.post('Runtime.evaluate', { expression: 'globalThis.inspectorWorkerFixture.count++' })
    const current = await command('Runtime.evaluate', { expression: 'globalThis.inspectorWorkerFixture' })
    const objectId = current.result.objectId
    assert.equal(typeof objectId, 'string')
    const adjusted = await command('Runtime.callFunctionOn', {
      objectId, functionDeclaration: 'function () { this.count++; this.log(); return this.count }',
    })
    assert.equal(adjusted.result.value, 42)
    assert.deepEqual(notices, [42])
    assert.deepEqual(logs, ['worker-inspector-test 42'])
    await assert.rejects(command('Runtime.invalidInspectorCommand'), { code: 'ERR_INSPECTOR_COMMAND', message: /-32601/ })
    assert.equal(globalThis.inspectorWorkerFixture.count, -1)

    const closing = []
    const pending = new Promise(resolve => {
      client.post('Runtime.evaluate', {
        expression: 'new Promise(resolve => { inspectorWorkerFixture.first = resolve })', awaitPromise: true,
      }, error => {
        closing.push(error?.code)
        resolve()
      })
    })
    // 先观察主线程已经开始求值，避免把尚未送达的请求当成正在等待的请求。
    const started = await command('Runtime.evaluate', { expression: 'typeof inspectorWorkerFixture.first' })
    assert.equal(started.result.value, 'function')
    client.disconnect()
    closing.push('disconnected')
    client.disconnect()
    assert.throws(() => client.post('Runtime.enable'), { code: 'ERR_INSPECTOR_NOT_CONNECTED' })
    await pending
    client.connectToMainThread()
    await assert.rejects(command('Runtime.getProperties', { objectId }), { code: 'ERR_INSPECTOR_COMMAND' })
    const read = { expression: 'globalThis.inspectorWorkerFixture.count' }
    assert.equal((await command('Runtime.evaluate', read)).result.value, 42)
    assert.deepEqual(closing, ['disconnected', 'ERR_INSPECTOR_CLOSED'])
    client.disconnect()
    client.connect()
    assert.equal((await command('Runtime.evaluate', read)).result.value, -1)
    client.disconnect()

    asyncClient.connectToMainThread()
    assert.throws(() => asyncClient.connect(), { code: 'ERR_INSPECTOR_ALREADY_CONNECTED' })
    const value = await asyncClient.post('Runtime.evaluate', {
      expression: 'Promise.resolve(globalThis.inspectorWorkerFixture.count + 1)', awaitPromise: true,
    })
    assert.equal(value.result.value, 43)
    const remaining = asyncClient.post('Runtime.evaluate', {
      expression: 'new Promise(resolve => { inspectorWorkerFixture.second = resolve })', awaitPromise: true,
    })
    const waiting = await asyncClient.post('Runtime.evaluate', { expression: 'typeof inspectorWorkerFixture.second' })
    assert.equal(waiting.result.value, 'function')
    asyncClient.disconnect()
    await assert.rejects(remaining, { code: 'ERR_INSPECTOR_CLOSED' })
    asyncClient.connectToMainThread()
    assert.equal((await asyncClient.post('Runtime.evaluate', read)).result.value, 42)
  }
  // 退出前由父端确认最后一次断开。Inspector 的等待队列本身不保持 Worker 存活。
  parentPort.ref()
  async function complete() {
    try {
      await check()
      client.disconnect()
      asyncClient.disconnect()
      const acknowledged = require('node:events').once(parentPort, 'message')
      parentPort.postMessage('detached')
      assert.deepEqual(await acknowledged, ['released'])
      parentPort.postMessage('ok')
    } catch (error) {
      parentPort.postMessage(error.stack || String(error))
    } finally {
      client.disconnect()
      asyncClient.disconnect()
      parentPort.unref()
    }
  }
  complete()
`
globalThis.inspectorWorkerFixture = {
  count: 40,
  log() { inspector.console.log('worker-inspector-test', this.count) },
}
try {
  const worker = new Worker(source, { eval: true })
  const exit = once(worker, 'exit')
  try {
    assert.deepEqual(await once(worker, 'message'), ['detached'])
    const completed = once(worker, 'message')
    await new Promise(resolve => setImmediate(resolve))
    globalThis.inspectorWorkerFixture.first()
    globalThis.inspectorWorkerFixture.second()
    worker.postMessage('released')
    assert.deepEqual(await completed, ['ok'])
    assert.equal(globalThis.inspectorWorkerFixture.count, 42)
    assert.deepEqual(await exit, [0])
  } finally {
    await worker.terminate()
  }
} finally {
  delete globalThis.inspectorWorkerFixture
}
'ok'
