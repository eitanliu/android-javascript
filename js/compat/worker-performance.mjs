// 测量目标为本次创建的子会话。父端独立计算两份快照的差值，不要求两端计时数值相同。
async function messages(require) {
  const assert = require('node:assert/strict')
  const { Worker } = require('node:worker_threads')
  const { once } = require('node:events')
  const worker = new Worker(`
    const { parentPort } = require('node:worker_threads')
    const { performance } = require('node:perf_hooks')
    const read = performance.eventLoopUtilization.bind(performance)
    const fake = { idle: 40000000, active: 30000000, utilization: -1 }
    Object.defineProperty(performance, 'eventLoopUtilization', { value: () => fake })
    parentPort.on('message', command => {
      if (command === 'stop') {
        parentPort.close()
        return
      }
      setTimeout(() => {
        const start = Date.now()
        while (Date.now() - start < 12) {}
        const data = Uint8Array.of(9, 8, 7)
        parentPort.postMessage({ command, loop: fake, sample: read(), data }, [data.buffer])
      }, 20)
    })
  `, { eval: true })
  const counter = worker.performance
  const read = counter.eventLoopUtilization
  const empty = { idle: 0, active: 0, utilization: 0 }
  const baseline = { idle: 2, active: 3 }
  const recent = { idle: 8, active: 5 }
  const exit = once(worker, 'exit')
  try {
    assert.equal(worker.performance, counter)
    assert.equal(Object.hasOwn(Worker.prototype, 'performance'), false)
    assert.deepEqual(Object.getOwnPropertyDescriptor(worker, 'performance'), {
      value: counter, enumerable: true, writable: true, configurable: true,
    })
    assert.deepEqual(Object.keys(counter), ['eventLoopUtilization'])
    assert.equal(read.length, 2)
    assert.equal(read.name, 'bound eventLoopUtilization')
    assert.equal(Object.hasOwn(read, 'prototype'), false)
    assert.deepEqual(read(), empty)
    assert.deepEqual(read(recent, baseline), empty)
    await once(worker, 'online')
    const online = read()
    assert.ok(online.active >= 0 && online.idle >= 0)
    assert.deepEqual(read.call(null, recent, baseline), { idle: 6, active: 2, utilization: 0.25 })
    assert.ok(Number.isNaN(read(recent, recent).utilization))
    let previous = online
    for (const command of ['first', 'second']) {
      const message = once(worker, 'message')
      worker.postMessage(command)
      const [packet] = await message
      assert.deepEqual(Object.keys(packet).sort(), ['command', 'data', 'loop', 'sample'])
      assert.equal(packet.command, command)
      assert.deepEqual([...packet.data], [9, 8, 7])
      assert.equal(packet.loop.utilization, -1)
      const snapshot = read()
      assert.notEqual(snapshot, previous)
      assert.notEqual(snapshot.active, packet.loop.active)
      assert.ok(packet.sample.active > 0 && packet.sample.idle > 0)
      const delta = read(snapshot, previous)
      assert.equal(delta.active, snapshot.active - previous.active)
      assert.equal(delta.idle, snapshot.idle - previous.idle)
      assert.ok(delta.active > 0 && delta.idle > 0)
      assert.equal(delta.utilization, delta.active / (delta.active + delta.idle))
      const elapsed = read(previous)
      assert.ok(elapsed.active > 0 && elapsed.idle > 0)
      assert.equal(elapsed.utilization, elapsed.active / (elapsed.active + elapsed.idle))
      assert.equal(snapshot.utilization, snapshot.active / (snapshot.active + snapshot.idle))
      previous = snapshot
    }
    worker.postMessage('stop')
    assert.deepEqual(await exit, [0])
    assert.equal(worker.performance, counter)
    assert.deepEqual(read(), empty)
    assert.deepEqual(read(recent, baseline), empty)
  } finally {
    await worker.terminate()
  }
  return 'ok'
}

// 没有用户消息时也能在标准输出和错误事件上观察子端活动。退出或主动终止后均清空父端快照。
async function lifecycle(require) {
  const assert = require('node:assert/strict')
  const { Worker } = require('node:worker_threads')
  const { once } = require('node:events')
  for (const failure of [false, true]) {
    const worker = new Worker(`
      const { parentPort } = require('node:worker_threads')
      parentPort.on('message', fail => setImmediate(() => {
        const start = Date.now()
        while (Date.now() - start < 12) {}
        if (fail) throw Error('timed failure')
        process.stdout.write('ready')
      }))
    `, { eval: true, stdout: true })
    const count = worker.performance.eventLoopUtilization
    const exited = new Promise(resolve => worker.once('exit', code => resolve([code, count()])))
    try {
      await once(worker, 'online')
      const before = count()
      const next = new Promise(resolve => {
        if (failure) worker.once('error', error => resolve([error.message, count()]))
        else worker.stdout.once('data', bytes => resolve([bytes.toString(), count()]))
      })
      worker.postMessage(failure)
      const [value, after] = await next
      assert.equal(value, failure ? 'timed failure' : 'ready')
      assert.ok(after.active > before.active)
      if (!failure) assert.equal(await worker.terminate(), 1)
      assert.deepEqual(await exited, [1, { idle: 0, active: 0, utilization: 0 }])
    } finally {
      await worker.terminate()
    }
  }
  // 监听器直接抛错时同轮派发仍会完成。无异常捕获器时，父端依次收到 error 和退出码 1。
  const worker = new Worker(`
    const { parentPort } = require('node:worker_threads')
    const failure = new TypeError('worker message')
    parentPort.on('message', () => { throw failure })
    parentPort.once('message', () => { failure.code = 'E_LISTENERS_FINISHED' })
  `, { eval: true })
  const events = []
  const exit = new Promise(resolve => worker.once('exit', code => {
    events.push(['exit', code])
    resolve()
  }))
  worker.on('error', error => events.push(['error', error.name, error.code, error.message]))
  try {
    await once(worker, 'online')
    worker.postMessage('throw')
    await exit
    assert.deepEqual(events, [
      ['error', 'TypeError', 'E_LISTENERS_FINISHED', 'worker message'],
      ['exit', 1],
    ])
    assert.deepEqual(worker.performance.eventLoopUtilization(), { idle: 0, active: 0, utilization: 0 })
  } finally {
    await worker.terminate()
  }
  return 'ok'
}

// 同一条消息的后续监听器仍会完成，异步失败只经子线程未捕获异常流程交付一次。
async function rejections(require) {
  const assert = require('node:assert/strict')
  const { Worker } = require('node:worker_threads')
  const source = `
    const { parentPort, workerData: { kind, handled } } = require('node:worker_threads')
    const failure = new TypeError('worker rejection')
    const trace = []
    process.on('unhandledRejection', () => {
      parentPort.postMessage('unexpected unhandled rejection')
      parentPort.close()
    })
    process.on('uncaughtExceptionMonitor', (error, origin) => trace.push(['monitor', error === failure, origin]))
    if (handled) process.on('uncaughtException', (error, origin) => {
      trace.push(['caught', error === failure, origin, error.code])
      setImmediate(() => {
        parentPort.postMessage(trace)
        parentPort.close()
      })
    })
    if (kind === 'promise') {
      parentPort.on('message', async value => {
        trace.push(value)
        await Promise.resolve()
        throw failure
      })
    } else if (kind === 'thenable') {
      parentPort.onmessage = event => {
        trace.push(event.data)
        const result = {
          then(fulfilled, rejected) {
            trace.push(['then', this === result, fulfilled === undefined])
            rejected(failure)
          },
        }
        return result
      }
    } else {
      parentPort.addEventListener('message', event => {
        trace.push(event.data)
        return { get then() { throw failure } }
      })
    }
    parentPort.once('message', () => {
      failure.code = 'E_OTHER_LISTENER'
      trace.push('second')
    })
  `
  for (const kind of ['promise', 'thenable', 'getter']) {
    for (const handled of [false, true]) {
      const worker = new Worker(source, { eval: true, workerData: { kind, handled } })
      const events = []
      const ended = new Promise(resolve => worker.once('exit', code => {
        events.push(['exit', code])
        resolve()
      }))
      worker.on('message', value => events.push(['message', value]))
      worker.on('error', error => events.push(['error', error.name, error.message, error.code]))
      worker.postMessage('first')
      await ended
      const trace = ['first']
      if (kind === 'thenable') trace.push(['then', true, true])
      trace.push('second', ['monitor', true, 'uncaughtException'], ['caught', true, 'uncaughtException', 'E_OTHER_LISTENER'])
      assert.deepEqual(events, handled ? [
        ['message', trace], ['exit', 0],
      ] : [
        ['error', 'TypeError', 'worker rejection', 'E_OTHER_LISTENER'], ['exit', 1],
      ])
    }
  }
  return 'ok'
}

export function workerPerformanceCases() {
  const path = 'node:worker_threads.Worker.prototype.performance'
  const cases = [messages, lifecycle].map(run => {
    const id = 'behavior/worker-performance-' + run.name
    const sourceVerificationTypes = { [path]: 'value', [path + '.eventLoopUtilization']: 'call' }
    return {
      id, filename: id + '.cjs', category: 'behavior', modules: ['node:worker_threads'],
      apis: Object.keys(sourceVerificationTypes), sourceVerificationTypes,
      measurement: { node: 'Node.js 子线程事件循环', android: '子会话在启动、消息、标准输出或异常处的最近一次循环快照' },
      source: 'return await (' + run.toString() + ')(require)',
    }
  })
  const id = 'behavior/worker-message-rejections'
  const verificationTypes = {
    'node:worker_threads.Worker.prototype.postMessage': 'call',
    'node:worker_threads.Worker.prototype.on': 'event',
    'node:worker_threads.Worker.prototype.once': 'event',
    'node:worker_threads.MessagePort.prototype.on': 'event',
    'node:worker_threads.MessagePort.prototype.once': 'event',
    'node:worker_threads.MessagePort.prototype.onmessage': 'setter',
    'node:worker_threads.MessagePort.prototype.addEventListener': 'event',
  }
  const apis = Object.keys(verificationTypes)
  cases.push({
    id, filename: id + '.cjs', category: 'behavior', modules: ['node:worker_threads'],
    apis, verifiedApis: apis, verificationTypes, source: 'return await (' + rejections + ')(require)',
  })
  return cases
}
