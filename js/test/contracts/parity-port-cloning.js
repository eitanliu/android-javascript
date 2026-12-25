const assert = require('node:assert/strict')
const events = require('node:events')
const { inspect } = require('node:util')
const workers = require('node:worker_threads')
assert.equal(structuredClone.length, 2)
const { MessageChannel, MessagePort, BroadcastChannel, markAsUncloneable, receiveMessageOnPort } = workers
assert.equal((await import('node:worker_threads')).markAsUncloneable, markAsUncloneable)
assert.deepEqual(workers.resourceLimits, {})

// 静态默认值和事件模块的默认值分别保存。新端口读取事件模块在构造时的设置。
const limit = events.defaultMaxListeners
const initial = MessagePort.defaultMaxListeners
try {
  events.defaultMaxListeners = 23
  assert.equal(MessagePort.defaultMaxListeners, initial)
  const pair = new MessageChannel()
  assert.equal(pair.port1.getMaxListeners(), 23)
  pair.port1.close()
} finally {
  events.defaultMaxListeners = limit
}

// 不可克隆标记针对对象身份，隐藏成员不遍历，原生的专用数组和缓冲区序列化仍可用。
const frozen = Object.freeze({ id: 7 })
const rejected = { name: 'DataCloneError', code: 25, message: 'Cannot clone object of unsupported type.' }
assert.equal(markAsUncloneable(frozen), undefined)
assert.equal(markAsUncloneable(frozen), undefined)
assert.equal(workers.isMarkedAsUntransferable(frozen), false)
assert.throws(() => structuredClone(frozen), rejected)
assert.throws(() => structuredClone(new Map([[frozen, true]])), rejected)
assert.throws(() => structuredClone(new Set([{ nested: frozen }])), rejected)
assert.deepEqual(structuredClone(Object.create(frozen)), {})
assert.deepEqual(structuredClone(Object.defineProperty({}, 'hidden', { value: frozen })), {})
for (const value of [null, undefined, 1, 'abc', [7], Uint8Array.of(4), new Map([[1, 2]])]) {
  markAsUncloneable(value)
  assert.deepEqual(structuredClone(value), value)
}
assert.throws(() => structuredClone(), { code: 'ERR_MISSING_ARGS' })
assert.throws(() => structuredClone(null, { transfer: [null] }), { code: 'ERR_INVALID_ARG_TYPE' })

// 校验整个图后再提交转移，任何成员失败时端口和缓冲区都保持可用。
const { port1: sender, port2: receiver } = new MessageChannel()
const { port1: source, port2: peer } = new MessageChannel()
const broadcast = new BroadcastChannel('cloning')
const bytes = Uint8Array.of(9, 4)
const failed = { name: 'DataCloneError', code: 25 }
try {
  assert.throws(() => sender.postMessage(frozen), rejected)
  assert.throws(() => broadcast.postMessage([frozen]), rejected)
  assert.throws(() => sender.postMessage(sender, [sender]), failed)
  assert.throws(() => sender.postMessage('x', [null]), failed)
  assert.throws(() => sender.postMessage('x', { transfer: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => structuredClone(source), failed)
  assert.throws(() => sender.postMessage({ source }), failed)
  assert.throws(() => structuredClone(source, { transfer: [source, source] }), failed)
  assert.throws(() => sender.postMessage([source, bytes, frozen], [source, bytes.buffer]), rejected)
  assert.equal(bytes.byteLength, 2)
  assert.equal(receiveMessageOnPort(receiver), undefined)
  assert.equal(inspect(broadcast), "BroadcastChannel { name: 'cloning', active: true }")
  assert.equal(inspect(broadcast, { depth: 0 }), 'BroadcastChannel [Object]')
  assert.equal(inspect(sender).includes('refed: false'), true)
  sender.ref()
  const snapshot = sender[inspect.custom]()
  assert.equal(snapshot.active, true)
  assert.equal(snapshot.refed, true)
  sender.unref()
  assert.equal(snapshot.refed, true)
  peer.postMessage('pending')
  const delivered = new Promise(resolve => { receiver.onmessage = resolve })
  sender.postMessage({ source, again: source, bytes }, { transfer: [source, bytes.buffer] })
  assert.equal(bytes.byteLength, 0)
  assert.equal(source.postMessage('detached'), undefined)
  assert.throws(() => structuredClone(source, { transfer: [source] }), failed)
  const { ports, data } = await delivered
  assert.equal(ports.length, 1)
  assert.equal(ports[0], data.source)
  assert.equal(ports[0], data.again)
  assert.deepEqual([...data.bytes], [9, 4])
  assert.deepEqual(receiveMessageOnPort(data.source), { message: 'pending' })
  const moved = structuredClone(data.source, { transfer: [data.source] })
  moved.postMessage('reply')
  assert.deepEqual(receiveMessageOnPort(peer), { message: 'reply' })
  moved.close()
} finally {
  broadcast.close()
  sender.close()
  receiver.close()
  source.close()
  peer.close()
}
assert.equal(inspect(broadcast), "BroadcastChannel { name: 'cloning', active: false }")
'ok'
