const inspect = '[Symbol.for("nodejs.util.inspect.custom")]'
const tag = '[Symbol.toStringTag]'
const handlers = ['addEventListener', 'dispatchEvent', 'removeEventListener', 'onmessage', 'onmessageerror']

// 两个公开事件构造器各自执行继承方法，检查派发期间和派发结束后的状态。
function events(assert, name) {
  const Type = globalThis[name]
  const target = new EventTarget()
  const channel = new MessageChannel()
  try {
    const data = { value: 4 }
    const init = {
      bubbles: true, cancelable: true, composed: true, code: 1000, reason: 'finished', wasClean: true,
      data, lastEventId: 23, origin: 'local', source: channel.port1, ports: [channel.port2],
    }
    const event = new Type('sample', init)
    assert.deepEqual([Type.NONE, Type.CAPTURING_PHASE, Type.AT_TARGET, Type.BUBBLING_PHASE], [0, 1, 2, 3])
    assert.equal(event[Symbol.toStringTag], name)
    assert.equal(event[Symbol.for('nodejs.util.inspect.custom')](-1, {}), name)
    assert.equal(event.type, 'sample')
    assert.equal(event.bubbles, true)
    assert.equal(event.cancelable, true)
    assert.equal(event.composed, true)
    assert.equal(event.isTrusted, false)
    assert.ok(Number.isFinite(event.timeStamp))
    if (name === 'CloseEvent') {
      assert.deepEqual([event.code, event.reason, event.wasClean], [1000, 'finished', true])
      assert.equal(new CloseEvent('close', { code: 65537n, reason: 'a\udc00' }).code, 1)
      assert.equal(new CloseEvent('close', { reason: 'a\udc00' }).reason, 'a\ufffd')
    } else {
      init.ports.length = 0
      assert.equal(event.data, data)
      assert.equal(event.origin, 'local')
      assert.equal(event.lastEventId, '23')
      assert.equal(event.source, channel.port1)
      assert.equal(event.ports.length, 1)
      assert.equal(event.ports[0], channel.port2)
      assert.ok(Object.isFrozen(event.ports))
      const next = event.initMessageEvent('next', true, true, 42, 'a\udc00', 'b\udc00', channel.port2, [channel.port1])
      assert.notEqual(next, event)
      assert.equal(next.data, 42)
      assert.equal(next.origin, 'a\ufffd')
      assert.equal(next.lastEventId, 'b\udc00')
      assert.equal(next.source, channel.port2)
      assert.equal(next.ports[0], channel.port1)
      assert.throws(() => event.initMessageEvent(), TypeError)
      assert.throws(() => new MessageEvent('message', { ports: '' }), TypeError)
    }
    const keys = []
    new Type('order', new Proxy({}, { get(_, key) { keys.push(key) } }))
    assert.deepEqual(keys, name === 'CloseEvent'
      ? ['bubbles', 'cancelable', 'code', 'composed', 'reason', 'wasClean']
      : ['bubbles', 'cancelable', 'composed', 'data', 'lastEventId', 'origin', 'ports', 'source'])
    const log = []
    target.addEventListener('sample', e => {
      log.push([e === event, e.target === target, e.srcElement === target, e.currentTarget === target,
        e.composedPath().length, e.composedPath()[0] === target, e.eventPhase])
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
    })
    target.addEventListener('sample', () => log.push('unexpected'))
    assert.equal(target.dispatchEvent(event), false)
    assert.deepEqual(log, [[true, true, true, true, 1, true, Type.AT_TARGET]])
    assert.equal(event.currentTarget, null)
    assert.equal(event.eventPhase, Type.NONE)
    assert.equal(event.cancelBubble, true)
    assert.equal(event.defaultPrevented, true)
    assert.equal(event.returnValue, false)
    const changed = new Type('other')
    changed.initEvent('new', false, true)
    assert.equal(changed.type, 'new')
    changed.cancelBubble = true
    changed.returnValue = false
    assert.equal(changed.cancelBubble, true)
    assert.equal(changed.defaultPrevented, true)
    return name
  } finally {
    channel.port1.close()
    channel.port2.close()
  }
}

// 属性监听器使用真实消息。messageerror 只验证显式事件派发，不把它计作反序列化失败。
function attributes(assert, target) {
  const log = []
  const record = event => log.push([event.type, event.data, event.target === target])
  target.addEventListener('probe', record)
  assert.equal(target.dispatchEvent(new MessageEvent('probe', { data: 1 })), true)
  target.removeEventListener('probe', record)
  target.dispatchEvent(new MessageEvent('probe', { data: 2 }))
  target.onmessageerror = record
  assert.equal(target.onmessageerror, record)
  target.dispatchEvent(new MessageEvent('messageerror', { data: 3 }))
  target.onmessageerror = 'disabled'
  assert.equal(target.onmessageerror, 'disabled')
  target.dispatchEvent(new MessageEvent('messageerror', { data: 4 }))
  target.onmessageerror = null
  assert.equal(target.onmessageerror, null)
  assert.deepEqual(log, [['probe', 1, true], ['messageerror', 3, true]])
}

async function ports(assert, _, attributes) {
  const channel = new MessageChannel()
  const { port1: left, port2: right } = channel
  const inspect = Symbol.for('nodejs.util.inspect.custom')
  try {
    assert.equal(channel[Symbol.toStringTag], 'MessageChannel')
    assert.equal(right[Symbol.toStringTag], 'MessagePort')
    assert.equal(MessagePort.defaultMaxListeners, 10)
    assert.equal(right.getMaxListeners(), 10)
    assert.equal(right.setMaxListeners(15), undefined)
    assert.equal(right.getMaxListeners(), 15)
    assert.equal(right.hasRef(), false)
    assert.equal(right.ref(), undefined)
    assert.equal(right.hasRef(), true)
    const snapshot = right[inspect]()
    assert.equal(snapshot.active, true)
    assert.equal(snapshot.refed, true)
    assert.equal(right.unref(), undefined)
    assert.equal(right.hasRef(), false)
    attributes(assert, right)
    const values = []
    const listener = value => values.push(value)
    assert.equal(right.addListener('tick', listener), right)
    assert.equal(right.on('tick', listener), right)
    assert.equal(right.once('tick', value => values.push(value + 1)), right)
    assert.equal(right.listenerCount('tick'), 2)
    assert.ok(right.eventNames().includes('tick'))
    assert.equal(right.emit('tick', 4), true)
    assert.equal(right.listenerCount('tick'), 1)
    assert.equal(right.off('tick', listener), right)
    assert.equal(right.emit('tick', 5), false)
    right.on('tick', listener)
    assert.equal(right.removeListener('tick', listener), right)
    assert.equal(right.listenerCount('tick'), 0)
    right.on('tick', listener)
    assert.equal(right.removeAllListeners('tick'), right)
    assert.equal(right.emit('tick', 6), false)
    assert.deepEqual(values, [4, 5])
    const previous = () => assert.fail('removed handler')
    right.onmessage = previous
    right.removeAllListeners('message')
    assert.equal(right.listenerCount('message'), 0)
    assert.equal(right.onmessage, previous)
    const input = { nested: [1] }
    assert.equal(left.postMessage(input), true)
    input.nested[0] = 2
    const delivered = Promise.withResolvers()
    right.onmessage = delivered.resolve
    assert.equal(right.onmessage, delivered.resolve)
    assert.equal(right.listenerCount('message'), 1)
    assert.equal(right.start(), undefined)
    const event = await delivered.promise
    assert.equal(event.target, right)
    assert.deepEqual(event.data, { nested: [1] })
    assert.throws(() => left.postMessage(() => {}), { name: 'DataCloneError' })
    await new Promise(resolve => left.close(resolve))
    return values
  } finally {
    left.close()
    right.close()
  }
}

async function broadcast(assert, _, attributes) {
  const sender = new BroadcastChannel('local-notices')
  const receiver = new BroadcastChannel('local-notices')
  try {
    assert.equal(receiver[Symbol.toStringTag], 'BroadcastChannel')
    assert.equal(receiver.name, 'local-notices')
    assert.equal(receiver.unref(), receiver)
    assert.equal(receiver.ref(), receiver)
    const inspect = Symbol.for('nodejs.util.inspect.custom')
    assert.equal(receiver[inspect](1, {}), "BroadcastChannel { name: 'local-notices', active: true }")
    attributes(assert, receiver)
    const delivered = Promise.withResolvers()
    receiver.onmessage = delivered.resolve
    assert.equal(receiver.onmessage, delivered.resolve)
    const data = { value: 'original' }
    assert.equal(sender.postMessage(data), undefined)
    data.value = 'updated'
    const event = await delivered.promise
    assert.equal(event.target, receiver)
    assert.equal(event.data.value, 'original')
    assert.equal(receiver.close(), undefined)
    assert.equal(receiver[inspect](1, {}), "BroadcastChannel { name: 'local-notices', active: false }")
    assert.throws(() => receiver.postMessage(1), { name: 'InvalidStateError' })
    return event.data.value
  } finally {
    sender.close()
    receiver.close()
  }
}

function members(name, type, keys) {
  return Object.fromEntries(keys.map(key => ['global.' + name + (key.startsWith('[') ? '' : '.') + key, type]))
}

function sample(name, execute, globalVerificationTypes) {
  const id = 'behavior/global-messaging-' + name.toLowerCase()
  return {
    id, filename: id + '.cjs', category: 'behavior', modules: ['global'],
    apis: Object.keys(globalVerificationTypes), globalVerificationTypes,
    source: 'return await (' + execute + ')(require("node:assert/strict"), ' + JSON.stringify(name) + ', ' + attributes + ')',
  }
}

export function globalMessagingCases() {
  const cases = ['CloseEvent', 'MessageEvent'].map(name => {
    const type = name + '.prototype'
    const extra = name === 'CloseEvent' ? ['code', 'reason', 'wasClean'] : ['data', 'lastEventId', 'origin', 'ports', 'source']
    return sample(name, events, {
      ...members(name, 'value', ['NONE', 'CAPTURING_PHASE', 'AT_TARGET', 'BUBBLING_PHASE']),
      ...members(type, 'value', [tag]),
      ...members(type, 'getter', ['bubbles', 'cancelable', 'composed', 'currentTarget', 'defaultPrevented', 'eventPhase',
        'isTrusted', 'srcElement', 'target', 'timeStamp', 'type', ...extra]),
      ...members(type, 'setter', ['cancelBubble', 'returnValue']),
      ...members(type, 'call', ['composedPath', 'initEvent', 'preventDefault', 'stopImmediatePropagation', 'stopPropagation',
        inspect, ...(name === 'MessageEvent' ? ['initMessageEvent'] : [])]),
    })
  })
  cases.push(sample('MessagePort', ports, {
    ...members('MessageChannel.prototype', 'value', [tag]),
    ...members('MessagePort', 'value', ['defaultMaxListeners']),
    ...members('MessagePort.prototype', 'value', [tag]),
    ...members('MessagePort.prototype', 'event', [...handlers, 'addListener', 'emit', 'off', 'on', 'once',
      'removeAllListeners', 'removeListener']),
    ...members('MessagePort.prototype', 'call', ['close', 'eventNames', 'getMaxListeners', 'hasRef', 'listenerCount',
      'postMessage', 'ref', 'setMaxListeners', 'start', 'unref', inspect]),
  }))
  cases.push(sample('BroadcastChannel', broadcast, {
    ...members('BroadcastChannel.prototype', 'value', [tag]),
    ...members('BroadcastChannel.prototype', 'getter', ['name']),
    ...members('BroadcastChannel.prototype', 'event', handlers),
    ...members('BroadcastChannel.prototype', 'call', ['close', 'postMessage', 'ref', 'unref', inspect]),
  }))
  return cases
}
