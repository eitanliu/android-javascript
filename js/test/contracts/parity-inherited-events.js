const assert = require('node:assert/strict')
const { CloseEvent, MessageEvent, WebSocket } = require('node:http')
const { ReadableStream } = require('node:stream/web')
const { MessageChannel } = require('node:worker_threads')
const close = new CloseEvent('close', { cancelable: true, bubbles: true, composed: true })
assert.equal(close.bubbles, true)
assert.equal(close.composed, true)
assert.equal(close.isTrusted, false)
assert.equal(close.returnValue, true)
close.preventDefault()
assert.equal(close.returnValue, false)

// 重新初始化消息时生成另一对象。移除监听器后不应继续分发到原监听器。
const { port1, port2 } = new MessageChannel()
try {
  const message = new MessageEvent('message', { lastEventId: 9, source: port1, bubbles: true, composed: true })
  const next = message.initMessageEvent('next', false, true, 'value', 'origin', 'next-id', port2, [port1])
  assert.notEqual(next, message)
  assert.equal(message.lastEventId, '9')
  assert.equal(message.source, port1)
  assert.equal(message.bubbles, true)
  assert.equal(message.composed, true)
  assert.equal(next.lastEventId, 'next-id')
  assert.equal(next.source, port2)
  assert.equal(next.ports[0], port1)
  assert.equal(next.bubbles, false)
  assert.equal(next.composed, false)
  const seen = []
  function record(event) {
    seen.push(event.lastEventId)
  }
  port1.addEventListener('next', record)
  port1.dispatchEvent(next)
  port1.removeEventListener('next', record)
  port1.dispatchEvent(next)
  assert.deepEqual(seen, ['next-id'])
} finally {
  port1.close()
  port2.close()
}

// 只检查 WebSocket 对非法接收者的拒绝路径，不创建连接。
const receiver = Object.create(WebSocket.prototype)
for (const field of ['readyState', 'bufferedAmount', 'url', 'extensions', 'protocol', 'binaryType']) {
  assert.throws(() => Reflect.get(WebSocket.prototype, field, receiver), TypeError)
}
assert.throws(() => receiver.send('invalid receiver'), TypeError)
assert.throws(() => receiver.close(1000), TypeError)

// 取得读锁不代表已经消费数据。读取后释放锁也不会让流恢复未读状态。
const disturbed = Symbol.for('nodejs.stream.disturbed')
const stream = new ReadableStream({ start(controller) { controller.enqueue(42); controller.close() } })
const reader = stream.getReader()
assert.equal(stream[disturbed], false)
assert.equal((await reader.read()).value, 42)
assert.equal(stream[disturbed], true)
reader.releaseLock()
assert.equal(stream[disturbed], true)
'ok'
