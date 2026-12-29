const assert = require('node:assert/strict')
const { MessageChannel, BroadcastChannel } = require('node:worker_threads')
const http = require('node:http')
// 阶段值由 Event 构造器提供，子类继承常量，事件实例只通过 eventPhase 报告当前阶段。
for (const [name, value] of Object.entries({ NONE: 0, CAPTURING_PHASE: 1, AT_TARGET: 2, BUBBLING_PHASE: 3 })) {
  assert.deepEqual(Object.getOwnPropertyDescriptor(Event, name), {
    value, writable: false, configurable: false, enumerable: true,
  })
  for (const Type of [Event, CustomEvent, http.MessageEvent, http.CloseEvent]) {
    assert.equal(Type[name], value)
    assert.equal(Object.hasOwn(Type, name), Type === Event)
    assert.equal(name in Type.prototype, false)
    assert.equal(name in new Type('test'), false)
  }
}
const hybrid = Symbol.for('nodejs.internal.kHybridDispatch')
const descriptor = Object.getOwnPropertyDescriptor(EventTarget.prototype, hybrid)
assert.ok(descriptor.configurable && descriptor.writable && !descriptor.enumerable)
assert.equal(descriptor.value.length, 3)
assert.equal(descriptor.value.name, '[nodejs.internal.kHybridDispatch]')

// WebSocket 在独立的回环握手样本中使用真实连接验证。
const broadcast = new BroadcastChannel('hybrid-events')
const { port1, port2 } = new MessageChannel()
try {
  const data = { count: 12 }
  for (const target of [new EventTarget(), performance, broadcast, port1]) {
    assert.equal(target[hybrid], descriptor.value)
    const unused = new Event('idle')
    assert.equal(target[hybrid](data, 'idle', unused), true)
    assert.equal(unused.target, target)
    let received
    target.addEventListener('hybrid', event => {
      received = [event, event.currentTarget, event.eventPhase, event.composedPath()]
    }, { once: true })
    assert.equal(target[hybrid](data, 'hybrid'), undefined)
    const [event, current, phase, path] = received
    assert.ok(event instanceof CustomEvent)
    assert.equal(event.detail, data)
    assert.equal(event.type, 'hybrid')
    assert.equal(event.target, target)
    assert.equal(current, target)
    assert.equal(phase, Event.AT_TARGET)
    assert.equal(path.length, 1)
    assert.equal(path[0], target)
    assert.equal(event.currentTarget, null)
    assert.equal(event.eventPhase, Event.NONE)
    assert.equal(target[hybrid](data, 'hybrid'), true)
  }

  // MessagePort 依据监听方式传原值或 MessageEvent，广播目标直接混合派发时使用 CustomEvent。
  for (const type of ['message', 'messageerror']) {
    const values = []
    port1.once(type, value => values.push(value))
    port1.addEventListener(type, event => values.push(event), { once: true })
    broadcast.addEventListener(type, event => values.push(event), { once: true })
    port1[hybrid](data, type)
    broadcast[hybrid](data, type)
    assert.equal(values[0], data)
    assert.ok(values[1] instanceof MessageEvent)
    assert.equal(values[1].data, data)
    assert.ok(values[2] instanceof CustomEvent)
    assert.equal(values[2].detail, data)
  }

  // 指定分发键时保留原事件的类型及身份；DOM 监听器可以取消它，不改变内部调用的返回契约。
  const supplied = new Event('provided', { cancelable: true })
  const order = []
  port1.once('route', value => order.push(value))
  port1.addEventListener('route', event => {
    order.push(event, event.type)
    event.preventDefault()
  }, { once: true })
  port1.addEventListener('route', event => {
    order.push(event.currentTarget, event.eventPhase)
  }, { once: true })
  assert.equal(port1[hybrid](data, 'route', supplied), undefined)
  assert.deepEqual(order, [data, supplied, 'provided', null, Event.NONE])
  assert.equal(supplied.defaultPrevented, true)
  assert.equal(port1.dispatchEvent(supplied), false)

  // 立即停止会影响同一事件的再次分发。普通停止仅设置 cancelBubble，不移除同目标上的其他监听器。
  for (const immediate of [false, true]) {
    const target = new EventTarget()
    const event = new Event('stop')
    const calls = []
    target.addEventListener('stop', value => {
      calls.push(1)
      if (immediate) value.stopImmediatePropagation()
      else value.stopPropagation()
    })
    target.addEventListener('stop', () => calls.push(2))
    target[hybrid](data, 'stop', event)
    event.cancelBubble = false
    assert.equal(event.cancelBubble, true)
    target[hybrid](data, 'stop', event)
    assert.deepEqual(calls, immediate ? [1] : [1, 2, 1, 2])
  }
} finally {
  port1.close()
  port2.close()
  broadcast.close()
}
'ok'
