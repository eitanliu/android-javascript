// macOS 只绑定不监听时连接可能超时。将拒绝端口作为自有回环连接的源端口，全程占用且不监听。
// 供原生对照及测试桥共用。调用方在 finally 或 t.after 中关闭本例的连接和监听器。
export async function connectionEndpoint(require, family, port = 0, accepting = false) {
  const net = require('node:net')
  const { once } = require('node:events')
  const host = family === 4 ? '127.0.0.1' : '::1'
  const bound = new net.BoundSocket({ host, port, ipv6Only: family === 6 })
  const address = bound.address()
  const server = net.createServer()
  let owner, peer
  async function close() {
    owner?.destroy()
    peer?.destroy()
    if (server.listening) await new Promise(resolve => server.close(resolve))
  }
  try {
    if (accepting) {
      server.on('connection', socket => socket.destroy())
      server.listen(bound)
      await once(server, 'listening')
    } else {
      owner = new net.Socket({ handle: bound })
      server.listen({ host, port: 0, ipv6Only: family === 6 })
      await once(server, 'listening')
      const accepted = once(server, 'connection')
      owner.connect({ host, port: server.address().port, family })
      const [[connected]] = await Promise.all([accepted, once(owner, 'connect')])
      peer = connected
      if (owner.localPort !== address.port) throw Error('Bound port changed')
    }
    return { ...address, close }
  } catch (error) {
    await close()
    throw error
  }
}
