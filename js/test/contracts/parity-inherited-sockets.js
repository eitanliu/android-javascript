const assert = require('node:assert/strict')
const net = require('node:net')
const { TLSSocket } = require('node:tls')
const { ReadStream, WriteStream } = require('node:tty')

// 在未连接的实际 Socket 上借用各条继承路径。这里只验证共享的流操作，不访问终端或建立 TLS 连接。
for (const Type of [net.Stream, TLSSocket, ReadStream, WriteStream]) {
  const socket = new net.Socket()
  try {
    const { pause, resume, read, end } = Type.prototype
    socket.push(Buffer.from('abc'))
    assert.equal(pause.call(socket), socket)
    assert.equal(socket.isPaused(), true)
    assert.equal(read.call(socket, 2).toString(), 'ab')
    assert.equal(read.call(socket, 1).toString(), 'c')
    assert.equal(resume.call(socket), socket)
    assert.equal(socket.isPaused(), false)
    await new Promise((resolve, reject) => {
      socket.once('error', reject)
      assert.equal(end.call(socket, resolve), socket)
    })
    assert.equal(socket.writableFinished, true)
  } finally {
    socket.destroy()
  }
}
for (const Type of [net.Stream, net.Socket, TLSSocket, ReadStream, WriteStream]) {
  const socket = new net.Socket()
  try {
    const result = Type.prototype.compose.call(socket, async function* (input) {
      for await (const chunk of input) yield String(chunk).toUpperCase()
    })
    socket.push(Buffer.from('ready'))
    socket.push(null)
    assert.deepEqual(await result.toArray(), ['READY'])
  } finally {
    socket.destroy()
  }
}
'ok'
