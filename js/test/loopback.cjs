const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer } = require('node:net')

// 仅在测试显式选择的端口上授权临时回环监听。普通 socket 和 inspectorSocket 分别注入。
module.exports = function loopback(t) {
  let counter = 0
  const listeners = new Map()
  const sockets = new Map()
  const listening = Promise.withResolvers()
  t.after(() => {
    for (const { socket } of sockets.values()) socket.destroy()
    for (const { server } of listeners.values()) server.close()
  })
  async function transport(method, id, ...args) {
    if (method === 'listen') {
      assert.equal(id, '127.0.0.1')
      assert.equal(args[0], 0)
      assert.equal(args[1], 'TCP')
      const key = ++counter
      const pending = []
      const listener = { pending }
      const server = listener.server = createServer(socket => {
        const peer = ++counter
        sockets.set(peer, { socket, input: socket[Symbol.asyncIterator]() })
        const value = {
          id: peer, address: socket.remoteAddress, port: socket.remotePort, family: socket.remoteFamily,
          localAddress: socket.localAddress, localPort: socket.localPort,
        }
        if (listener.accept) {
          listener.accept.resolve(value)
          listener.accept = undefined
        } else pending.push(value)
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      listeners.set(key, listener)
      listening.resolve(server.address().port)
      return { ...server.address(), id: key }
    }
    if (method === 'accept') {
      const listener = listeners.get(id)
      if (listener.pending.length) return listener.pending.shift()
      listener.accept = Promise.withResolvers()
      return listener.accept.promise
    }
    if (method === 'close' && listeners.has(id)) {
      const { server, accept } = listeners.get(id)
      listeners.delete(id)
      accept?.reject(Error('Listener closed'))
      server.close()
      return
    }
    const { socket, input } = sockets.get(id)
    if (method === 'read') {
      const { value, done } = await input.next()
      return done ? null : value.toString('base64')
    }
    if (method === 'write') {
      const data = Buffer.from(args[0], 'base64')
      await new Promise((resolve, reject) => socket.write(data, error => error ? reject(error) : resolve()))
      return data.length
    }
    if (method === 'option') return
    if (method === 'end') return new Promise(resolve => socket.end(resolve))
    if (method !== 'close') throw Error('Unexpected socket operation: ' + method)
    socket.destroy()
    sockets.delete(id)
  }
  return { transport, listening: listening.promise, listeners, sockets }
}
