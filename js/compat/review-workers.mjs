const workers = 'node:worker_threads'
const port = workers + '.MessagePort'
const broadcast = workers + '.BroadcastChannel'
const inspect = '[Symbol.for("nodejs.util.inspect.custom")]'
const hybrid = '[Symbol.for("nodejs.internal.kHybridDispatch")]'

function paths(prefix, kind, names) {
  return Object.fromEntries(names.split(' ').map(name => [prefix + (name.startsWith('[') ? '' : '.') + name, kind]))
}

// 已有共享脚本直接核对的路径只补证据，不再运行第二份相同脚本。
const existing = {
  'integration/worker-locks': { [workers + '.locks']: 'call' },
  'integration/worker-share-env': { [workers + '.SHARE_ENV']: 'value' },
  'integration/worker-routing': { [workers + '.postMessageToThread']: 'call' },
  'integration/worker-stdio': paths(workers + '.Worker.prototype', 'getter', 'stdin stdout stderr'),
  'behavior/parity-cluster-primary': {
    ...paths('node:cluster', 'value', 'isWorker isMaster isPrimary settings SCHED_NONE SCHED_RR schedulingPolicy'),
    ...paths('node:cluster', 'call', 'setupMaster disconnect'),
    'node:cluster.Worker': 'constructor',
  },
  'behavior/parity-hybrid-events': {
    [port + '.prototype' + hybrid]: 'event',
    [broadcast + '.prototype' + hybrid]: 'event',
  },
  'behavior/parity-port-cloning': {
    [workers + '.resourceLimits']: 'value',
    [workers + '.markAsUncloneable']: 'call',
    [port + '.defaultMaxListeners']: 'value',
    [port + '.prototype' + inspect]: 'call',
    [broadcast + '.prototype' + inspect]: 'call',
    ...paths(port + '.prototype', 'call', 'ref unref'),
  },
  'behavior/parity-port-events': {
    [workers + '.receiveMessageOnPort']: 'call',
    [workers + '.MessageChannel.prototype[Symbol.toStringTag]']: 'value',
    [port + '.prototype[Symbol.toStringTag]']: 'value',
    ...paths(port + '.prototype', 'call', 'setMaxListeners getMaxListeners listenerCount'),
    ...paths(port + '.prototype', 'event', 'on once emit dispatchEvent'),
    [broadcast]: 'constructor',
    [broadcast + '.prototype[Symbol.toStringTag]']: 'value',
    [broadcast + '.prototype.name']: 'getter',
    ...paths(broadcast + '.prototype', 'call', 'close ref unref postMessage'),
  },
}

export function attachWorkerEvidence(cases) {
  return cases.map(test => {
    const additions = existing[test.id]
    if (!additions) return test
    const verificationTypes = { ...test.verificationTypes, ...additions }
    const verifiedApis = [...new Set([...(test.verifiedApis ?? []), ...Object.keys(additions)])]
    const apis = [...new Set([...test.apis, ...verifiedApis])]
    if (test.id === 'integration/worker-locks') {
      const verifiedBranches = { ...test.verifiedBranches, [workers + '.locks']: 'locks.request / locks.query' }
      return { ...test, apis, verifiedApis, verificationTypes, verifiedBranches }
    }
    return { ...test, apis, verifiedApis, verificationTypes }
  })
}

function sample(name, run, verificationTypes, ...args) {
  const id = 'behavior/review-workers-' + name
  const apis = Object.keys(verificationTypes)
  return {
    id, filename: id + '.cjs', category: 'behavior',
    modules: [...new Set(apis.map(key => key.split('.')[0]))],
    apis, verifiedApis: apis, verificationTypes,
    source: 'return await (' + run.toString() + ')(require, ...' + JSON.stringify(args) + ')',
  }
}

async function ports(require) {
  const assert = require('node:assert/strict')
  const { MessageChannel, MessagePort, BroadcastChannel } = require('node:worker_threads')
  const illegal = { code: 'ERR_CONSTRUCT_CALL_INVALID', name: 'TypeError', message: 'Constructor cannot be called' }
  assert.throws(() => new MessagePort(), illegal)
  assert.throws(() => MessagePort(), illegal)
  const { port1, port2 } = new MessageChannel()
  const broadcast = new BroadcastChannel('events')
  try {
    assert.equal(port1.constructor, MessagePort)
    assert.ok(port1 instanceof MessagePort)
    assert.equal(port1.start(), undefined)
    const data = []
    const save = value => data.push(value)
    assert.equal(port1.addListener('local', save), port1)
    assert.ok(port1.eventNames().includes('local'))
    assert.equal(port1.emit('local', 1), true)
    assert.equal(port1.off('local', save), port1)
    assert.equal(port1.listenerCount('local'), 0)
    port1.addListener('local', save)
    assert.equal(port1.removeListener('local', save), port1)
    assert.equal(port1.listenerCount('local'), 0)
    port1.addListener('local', save)
    assert.equal(port1.removeAllListeners('local'), port1)
    assert.ok(!port1.eventNames().includes('local'))
    assert.deepEqual(data, [1])
    for (const target of [port1, broadcast]) {
      assert.equal(target.constructor[Symbol.for('nodejs.event_target')], true)
      const received = []
      for (const kind of ['message', 'messageerror']) {
        const key = 'on' + kind
        const handler = event => received.push(event.data)
        assert.equal(target[key], null)
        target[key] = handler
        assert.equal(target[key], handler)
        assert.equal(target.dispatchEvent(new MessageEvent(kind, { data: kind })), true)
        target[key] = null
        assert.equal(target[key], null)
      }
      target.addEventListener('custom', save)
      target.dispatchEvent(new Event('custom'))
      target.removeEventListener('custom', save)
      const count = data.length
      target.dispatchEvent(new Event('custom'))
      assert.equal(data.length, count)
      assert.equal(data.at(-1).type, 'custom')
      assert.deepEqual(received, ['message', 'messageerror'])
    }
  } finally {
    broadcast.close()
    port1.close()
    port2.close()
  }
  return 'ok'
}

function transfers(require) {
  const assert = require('node:assert/strict')
  const workers = require('node:worker_threads')
  assert.equal(workers.threadId, 0)
  assert.equal(workers.threadName, '')
  assert.equal(workers.postMessageToThread[Symbol.toStringTag], 'AsyncFunction')
  const key = { key: 'local' }
  const item = { state: 1 }
  workers.setEnvironmentData(key, item)
  assert.equal(workers.getEnvironmentData(key), item)
  assert.equal(workers.getEnvironmentData({ key: 'local' }), undefined)
  workers.setEnvironmentData(key, undefined)
  assert.equal(workers.getEnvironmentData(key), undefined)
  const { port1, port2 } = new workers.MessageChannel()
  try {
    const bytes = Uint8Array.of(1, 2, 3)
    assert.equal(workers.isMarkedAsUntransferable(bytes.buffer), false)
    assert.equal(workers.markAsUntransferable(bytes.buffer), undefined)
    assert.equal(workers.isMarkedAsUntransferable(bytes.buffer), true)
    assert.throws(() => port1.postMessage(bytes, [bytes.buffer]), { name: 'DataCloneError' })
    assert.equal(bytes.byteLength, 3)
    port1.postMessage(bytes)
    bytes[0] = 9
    const copy = workers.receiveMessageOnPort(port2).message
    assert.deepEqual([...copy], [1, 2, 3])
  } finally {
    port1.close()
    port2.close()
  }
  return 'ok'
}

export function workerReviewCases() {
  const types = {
    [port]: 'error',
    ...paths(port + '.prototype', 'call', 'start eventNames off removeListener addListener removeAllListeners'),
    ...paths(broadcast + '.prototype', 'event', 'addEventListener removeEventListener dispatchEvent'),
  }
  for (const receiver of [port, broadcast]) {
    types[receiver + '[Symbol.for("nodejs.event_target")]'] = 'value'
    Object.assign(types, paths(receiver + '.prototype', 'setter', 'onmessage onmessageerror'))
  }
  return [
    ...eventCases(),
    sample('ports', ports, types),
    sample('transfers', transfers, {
      ...paths(workers, 'value', 'threadId threadName postMessageToThread[Symbol.toStringTag]'),
      ...paths(workers, 'call', 'getEnvironmentData setEnvironmentData isMarkedAsUntransferable markAsUntransferable'),
    }),
  ]
}

// 使用真实 Worker、未启动的 ChildProcess 或 cluster 自身。独立事件名不影响通信与生命周期事件。
async function events(require, kind) {
  const assert = require('node:assert/strict')
  const base = require('node:events')
  const cluster = require('node:cluster')
  const { ChildProcess } = require('node:child_process')
  const { Worker } = require('node:worker_threads')
  const Type = { Worker, ChildProcess, ClusterWorker: cluster.Worker }[kind]
  let target
  if (kind === 'Worker') {
    target = new Worker(`
      const { parentPort } = require('node:worker_threads')
      parentPort.on('message', value => parentPort.postMessage(value))
    `, { eval: true })
  } else if (kind === 'ChildProcess') target = new ChildProcess()
  else if (kind === 'ClusterWorker') target = new cluster.Worker({ id: 4, process: new ChildProcess() })
  else target = cluster

  try {
    if (kind === 'Worker') {
      await base.once(target, 'online')
      assert.equal(target.unref(), undefined)
      assert.equal(target.ref(), undefined)
      const response = base.once(target, 'message')
      target.postMessage('roundtrip')
      assert.deepEqual(await response, ['roundtrip'])
    } else if (kind === 'ClusterWorker') {
      // 拒绝无效信号时尚未启动任何进程，不把此项当作成功发出系统信号。
      assert.equal(target.id, 4)
      assert.equal(target.state, 'none')
      assert.equal(target.process.pid, undefined)
      for (const method of ['kill', 'destroy']) {
        assert.throws(() => target[method]('UNKNOWN_SIGNAL'), { code: 'ERR_UNKNOWN_SIGNAL' })
      }
    }
    const event = Symbol('delivery')
    const trace = []
    const tail = () => trace.push('tail')
    const main = () => trace.push('main')
    const first = () => trace.push('first')
    const once = () => trace.push('once')
    const front = () => trace.push('front')
    const original = target.getMaxListeners()
    assert.equal(target.setMaxListeners(12), target)
    assert.equal(target.getMaxListeners(), 12)
    target.on(event, main)
    target.addListener(event, tail)
    target.prependListener(event, front)
    target.once(event, once)
    target.prependOnceListener(event, first)
    assert.equal(target.listenerCount(event), 5)
    assert.ok(target.eventNames().includes(event))
    assert.deepEqual(target.listeners(event), [first, front, main, tail, once])
    assert.equal(target.rawListeners(event)[0].listener, first)
    if (Type) {
      assert.ok(target instanceof Type.EventEmitter)
      assert.equal(Type.getMaxListeners(target), 12)
      Type.setMaxListeners(16, target)
      assert.equal(target.getMaxListeners(), 16)
      assert.equal(Type.listenerCount(target, event), 5)
      assert.deepEqual(Type.getEventListeners(target, event), target.listeners(event))
      for (const key of ['captureRejections', 'captureRejectionSymbol', 'usingDomains', 'defaultMaxListeners',
        'kMaxEventTargetListeners', 'kMaxEventTargetListenersWarned']) assert.equal(Type[key], base[key])
      const resource = new Type.EventEmitterAsyncResource({ name: 'notification' })
      try {
        const observed = Type.once(resource, 'check')
        resource.emit('check', 7)
        assert.deepEqual(await observed, [7])
      } finally {
        resource.emitDestroy()
      }
      const queue = Type.on(target, event)
      try {
        assert.equal(target.emit(event, 123), true)
        assert.deepEqual((await queue.next()).value, [123])
      } finally {
        await queue.return()
      }
    } else assert.equal(target.emit(event, 123), true)
    assert.deepEqual(trace, ['first', 'front', 'main', 'tail', 'once'])
    assert.equal(target.off(event, main), target)
    assert.equal(target.removeListener(event, tail), target)
    assert.deepEqual(target.listeners(event), [front])
    assert.equal(target.removeAllListeners(event), target)
    assert.equal(target.emit(event), false)
    assert.equal(target.setMaxListeners(original), target)
    if (Type) {
      const errors = []
      const error = new Error('local event')
      target.once(Type.errorMonitor, value => errors.push(value))
      target.once('error', value => errors.push(value))
      const controller = new AbortController()
      const token = Type.addAbortListener(controller.signal, () => target.emit('error', error))
      controller.abort()
      token[Symbol.dispose]()
      assert.deepEqual(errors, [error, error])
    }
  } finally {
    if (kind === 'Worker') await target.terminate()
  }
  // 仅验证退出后的空对象。活动系统会话没有 Node 的分代堆、代码区与线程栈限额。
  if (kind === 'Worker') assert.deepEqual(target.resourceLimits, {})
  if (Type) assert.equal(Type.init.call(target), undefined)
  return 'ok'
}

function eventCases() {
  const cases = []
  for (const [kind, type] of [
    ['ChildProcess', 'node:child_process.ChildProcess'],
    ['ClusterWorker', 'node:cluster.Worker'],
    ['cluster', 'node:cluster'],
    ['Worker', workers + '.Worker'],
  ]) {
    const proto = kind === 'cluster' ? type : type + '.prototype'
    const verificationTypes = {
      ...paths(proto, 'event', 'emit addListener on prependListener once prependOnceListener'),
      ...paths(proto, 'call', 'setMaxListeners getMaxListeners removeListener off removeAllListeners listeners rawListeners listenerCount eventNames'),
    }
    if (kind !== 'cluster') Object.assign(verificationTypes, {
      [type]: 'constructor',
      ...paths(type, 'value', 'EventEmitter usingDomains captureRejectionSymbol captureRejections defaultMaxListeners ' +
        'kMaxEventTargetListeners kMaxEventTargetListenersWarned'),
      ...paths(type, 'call', 'init getEventListeners getMaxListeners setMaxListeners listenerCount'),
      ...paths(type, 'event', 'addAbortListener once on errorMonitor'),
      ...paths(type, 'constructor', 'EventEmitterAsyncResource'),
    })
    if (kind === 'ClusterWorker') Object.assign(verificationTypes, paths(proto, 'error', 'kill destroy'))
    if (kind === 'Worker') Object.assign(verificationTypes, {
      ...paths(proto, 'call', 'ref unref'),
      [proto + '.resourceLimits']: 'getter',
    })
    const test = sample('events-' + kind, events, verificationTypes, kind)
    if (kind === 'Worker') {
      test.verifiedBranches = { [proto + '.resourceLimits']: 'after-exit' }
      test.measurement = { node: '已退出 Worker 的空资源限制对象', android: '只核对退出后结果，无法取得活动 V8 各区限额' }
    }
    cases.push(test)
  }
  return cases
}
