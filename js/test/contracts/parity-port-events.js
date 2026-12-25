const assert = require('node:assert/strict')
const events = require('node:events')
const { MessageChannel, BroadcastChannel, receiveMessageOnPort } = require('node:worker_threads')

// 两类监听器共用顺序和去重规则。emit 传原始数据，显式 dispatchEvent 传原事件。
const channel = new MessageChannel()
const { port1, port2 } = channel
assert.equal(Object.prototype.toString.call(channel), '[object MessageChannel]')
assert.equal(Object.prototype.toString.call(port1), '[object MessagePort]')
assert.equal(port1.hasRef(), false)
assert.equal(port1.setMaxListeners(19), undefined)
assert.equal(events.getMaxListeners(port1), events.defaultMaxListeners)
assert.equal(port1.getMaxListeners(), 19)
events.setMaxListeners(21, port1)
assert.equal(port1.getMaxListeners(), 21)
assert.equal(events.getMaxListeners(port1), events.defaultMaxListeners)
assert.throws(() => port1.on(Symbol(), () => {}), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => port1.postMessage(), { code: 'ERR_MISSING_ARGS' })
assert.equal(port1.emit('error', 3), false)
const order = []
function first(value) {
  assert.equal(this, port1)
  order.push(value)
}
const controller = new AbortController()
assert.equal(port1.on('message', first), port1)
port1.addEventListener('message', first)
port1.addEventListener('message', e => order.push(e.data * 2), { signal: controller.signal })
port1.once('message', value => order.push(value * 3))
assert.equal(port1.hasRef(), true)
assert.equal(port1.listenerCount('message'), 3)
assert.equal(events.getEventListeners(port1, 'message')[0], first)
assert.equal(port1.emit('message', 5), true)
controller.abort()
assert.equal(port1.listenerCount('message'), 1)
const event = new MessageEvent('message', { data: 1 })
port1.dispatchEvent(event)
assert.deepEqual(order, [5, 10, 15, event])
port1.removeEventListener('message', first)
assert.equal(port1.hasRef(), false)
assert.equal(port1.removeAllListeners('unused'), port1)

// 关闭发送端时已排队的消息仍送达，关闭事件只触发一次并释放引用。
const received = []
port2.onmessage = event => received.push(event.data)
const closed = new Promise(resolve => port2.once('close', resolve))
port1.postMessage(11)
port1.postMessage(12)
const sender = new Promise(resolve => port1.close(resolve))
const [left, right] = await Promise.all([sender, closed])
assert.equal(left.type, 'close')
assert.equal(right.type, 'close')
assert.equal(port2.hasRef(), false)
assert.deepEqual(received, [11, 12])
assert.equal(port1.postMessage(13), undefined)

// 同名广播的接收者独立克隆；同步取走的数据不应再次派发。
const a = new BroadcastChannel('local')
assert.equal(globalThis.BroadcastChannel, BroadcastChannel)
const b = new BroadcastChannel('local')
const c = new BroadcastChannel('local')
try {
  assert.equal(a.name, 'local')
  assert.equal(a.unref().ref(), a)
  assert.equal(Object.prototype.toString.call(a), '[object BroadcastChannel]')
  assert.throws(() => a.postMessage(), { code: 'ERR_MISSING_ARGS' })
  const next = new Promise(resolve => { c.onmessage = event => resolve(event.data) })
  const data = { list: [4] }
  a.postMessage(data)
  data.list.push(5)
  const copy = receiveMessageOnPort(b)
  assert.deepEqual(copy, { message: { list: [4] } })
  copy.message.list.push(6)
  assert.equal(receiveMessageOnPort(a), undefined)
  assert.equal(receiveMessageOnPort(b), undefined)
  assert.deepEqual(await next, { list: [4] })
} finally {
  a.close()
  b.close()
  c.close()
}
assert.throws(() => a.postMessage(42), { name: 'InvalidStateError' })
assert.throws(() => receiveMessageOnPort(a), { code: 'ERR_INVALID_ARG_TYPE' })
'ok'
