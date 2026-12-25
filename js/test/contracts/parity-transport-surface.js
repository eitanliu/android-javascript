const assert = require('node:assert/strict')
const net = require('node:net')
const tls = require('node:tls')
const tty = require('node:tty')
const { Duplex } = require('node:stream')
const child = require('node:child_process')
const { Worker, MessageChannel, MessagePort } = require('node:worker_threads')
const { promisify } = require('node:util')

// 传输流共享 Socket 的读写入口。建立连接前请求数据只登记待读取状态，不应启动宿主 I/O。
for (const [name, length] of Object.entries({ read: 1, pause: 0, resume: 0, end: 3 })) {
  const entry = Object.getOwnPropertyDescriptor(net.Socket.prototype, name)
  assert.equal(entry.enumerable, true)
  assert.equal(entry.value.length, length)
  assert.notEqual(entry.value, Duplex.prototype[name])
  for (const Type of [net.Stream, tls.TLSSocket, tty.ReadStream, tty.WriteStream]) {
    assert.equal(Type.prototype[name], entry.value)
  }
}
for (const name of ['objectMode', 'readableObjectMode', 'writableObjectMode']) {
  assert.throws(() => new net.Socket({ [name]: true }), { code: 'ERR_INVALID_ARG_VALUE' })
}
const socket = new net.Socket({ highWaterMark: 1234 })
try {
  assert.equal(socket.readableHighWaterMark, 1234)
  assert.equal(socket.writableHighWaterMark, 1234)
  assert.equal(socket.read(1), null)
  assert.equal(socket.listenerCount('connect'), 1)
  assert.equal(socket.pause(), socket)
  assert.equal(socket.isPaused(), true)
  assert.equal(socket.resume(), socket)
  await new Promise((resolve, reject) => {
    socket.once('error', reject)
    assert.equal(socket.end(resolve), socket)
  })
  assert.equal(socket.destroyed, false)
  assert.equal(socket.readyState, 'readOnly')
} finally {
  socket.destroy()
}

// 工厂方法保留可构造调用和两种监听器签名，不建立对外连接。
for (const api of [net, tls]) {
  const event = api === net ? 'connection' : 'secureConnection'
  const handle = () => {}
  assert.equal(api.createServer.length, 2)
  const server = new api.createServer({ allowHalfOpen: true }, handle)
  assert.ok(server instanceof api.Server)
  assert.ok(server.listeners(event).includes(handle))
  assert.ok(api.createServer(handle).listeners(event).includes(handle))
  assert.throws(() => api.createServer(1), { code: 'ERR_INVALID_ARG_TYPE' })
}
assert.equal(tls.createSecureContext.length, 1)
assert.ok(new tls.createSecureContext(null) instanceof tls.SecureContext)
assert.equal(tls.TLSSocket.prototype.exportKeyingMaterial.length, 3)

// 不创建子进程，只检查信号校验、重复清理与自定义 Promise 包装的属性。
const proc = new child.ChildProcess()
assert.equal(proc.kill.length, 1)
assert.equal(proc.kill(), false)
assert.equal(proc.kill(0), false)
assert.throws(() => proc.kill('unknown-signal'), { code: 'ERR_UNKNOWN_SIGNAL' })
for (const name of ['spawn', 'kill', 'ref', 'unref', Symbol.dispose]) {
  assert.equal(Object.getOwnPropertyDescriptor(child.ChildProcess.prototype, name).enumerable, true)
}
let disposed = 0
proc.kill = () => {
  disposed++
  proc.killed = true
}
proc[Symbol.dispose]()
proc[Symbol.dispose]()
assert.equal(disposed, 1)
for (const method of [child.exec, child.execFile]) {
  assert.equal(Object.getOwnPropertyDescriptor(method, promisify.custom).configurable, false)
}

// 即使直接调用继承的方法，取消和一次性监听器也应正确释放引用。
assert.equal(Worker.prototype.postMessage.length, 0)
assert.equal(Worker.prototype.terminate.length, 1)
const { port1, port2 } = new MessageChannel()
try {
  assert.equal(MessagePort.prototype.addEventListener, EventTarget.prototype.addEventListener)
  assert.equal(MessagePort.prototype.removeEventListener, EventTarget.prototype.removeEventListener)
  const controller = new AbortController()
  EventTarget.prototype.addEventListener.call(port1, 'message', () => {}, { signal: controller.signal })
  assert.equal(port1.hasRef(), true)
  controller.abort()
  assert.equal(port1.hasRef(), false)
  const pending = new Promise(resolve => port1.addEventListener('message', resolve, { once: true }))
  port2.postMessage(7)
  assert.equal((await pending).data, 7)
  assert.equal(port1.hasRef(), false)
} finally {
  port1.close()
  port2.close()
}
'ok'
