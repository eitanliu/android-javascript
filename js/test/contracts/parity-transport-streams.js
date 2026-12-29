const assert = require('node:assert/strict')
const { Duplex, Transform, PassThrough } = require('node:stream')
const { buffer } = require('node:stream/consumers')
const net = require('node:net')
const tls = require('node:tls')
const repl = require('node:repl')

// 分别从各个公开构造器产生实例，通过真实的异步迭代组合流取回全部字节。
for (const Type of [Duplex, Transform, PassThrough, net.Socket, net.Stream, tls.TLSSocket]) {
  const stream = new Type()
  try {
    stream.push(Buffer.of(2, 3))
    stream.push(Buffer.of(4, 5))
    stream.push(null)
    const result = stream.compose(async function* (chunks) {
      for await (const chunk of chunks) yield Buffer.from(chunk.map(n => n * 2))
    })
    assert.deepEqual(await buffer(result), Buffer.of(4, 6, 8, 10))
  } finally {
    stream.destroy()
  }
}

// 只使用未连接实例中已经入队的字节；未完成 TLS 握手时检查导出调用的错误分支。
for (const Type of [net.Stream, tls.TLSSocket]) {
  const socket = new Type()
  try {
    assert.equal(socket.pause(), socket)
    assert.equal(socket.isPaused(), true)
    socket.push(Buffer.from('abcd'))
    assert.equal(socket.read(2).toString(), 'ab')
    assert.equal(socket.read(2).toString(), 'cd')
    assert.equal(socket.resume(), socket)
    socket.push(null)
    assert.equal(socket.end(), socket)
    assert.equal(socket.writableEnded, true)
  } finally {
    socket.destroy()
  }
}
const secure = new tls.TLSSocket()
try {
  assert.throws(() => secure.exportKeyingMaterial(32, 'test'), { code: 'ERR_TLS_INVALID_STATE' })
  assert.throws(() => secure.exportKeyingMaterial(0, 'test'), { code: 'ERR_OUT_OF_RANGE' })
} finally {
  secure.destroy()
}

// 在真实 REPL 实例上观测多参数事件、监听器接收者与 once 移除后的返回值。
const input = new PassThrough()
const output = new PassThrough()
const server = repl.start({ input, output, terminal: false, useGlobal: true, prompt: '' })
try {
  const seen = []
  server.once('sample', function (a, b) {
    seen.push([this === server, a, b])
  })
  assert.equal(server.emit('sample', 1, 2), true)
  assert.equal(server.emit('sample', 3, 4), false)
  assert.deepEqual(seen, [[true, 1, 2]])
} finally {
  server.close()
  input.destroy()
  output.destroy()
}
'ok'
