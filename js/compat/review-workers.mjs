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
    sample('ports', ports, types),
    sample('transfers', transfers, {
      ...paths(workers, 'value', 'threadId threadName postMessageToThread[Symbol.toStringTag]'),
      ...paths(workers, 'call', 'getEnvironmentData setEnvironmentData isMarkedAsUntransferable markAsUntransferable'),
    }),
  ]
}
