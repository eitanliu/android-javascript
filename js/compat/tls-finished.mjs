import { once } from 'node:events'
import { parsePKCS12 } from 'node:crypto'
import { createServer } from 'node:tls'

// 只读取公开方法的返回类型，验证数据不进入断言信息、日志或回传记录。
function status(socket) {
  return ['getFinished', 'getPeerFinished'].map(name => {
    try {
      if (!Buffer.isBuffer(socket[name]())) throw new Error('Expected a TLS Finished buffer')
      return 'Buffer'
    } catch (error) {
      if (error.code !== 'ENOTSUP') throw error
      return error.code
    }
  })
}

export async function localServer(version) {
  const { default: fixture } = await import('../test/audit/rsa-fixture.cjs')
  const pfx = Buffer.from(fixture.bundle().input.bundle, 'base64')
  const passphrase = 'fixture'
  const ca = parsePKCS12(pfx, { passphrase }).certificate.toString()
  const server = createServer({ pfx, passphrase, minVersion: version, maxVersion: version })
  let peer
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const connected = once(server, 'secureConnection').then(([socket]) => {
    peer = socket
    return status(socket)
  })
  return {
    port: server.address().port,
    options: { ca, servername: 'fixture.test' },
    peerState: () => connected,
    close() {
      peer?.destroy()
      server.close()
    },
  }
}

async function probe(version, inspectFinished, require) {
  const tls = require('node:tls')
  const { once } = require('node:events')
  const assert = require('node:assert/strict')
  const android = typeof globalThis.host?.tlsFinishedPort === 'function'
  const server = android ? {
    port: await host.tlsFinishedPort(), peerState: host.tlsFinishedState,
  } : await (await import('./tls-finished.mjs')).localServer(version)
  let socket
  try {
    socket = tls.connect({
      host: '127.0.0.1', port: server.port, ...server.options, minVersion: version, maxVersion: version,
    })
    assert.ok(socket.getFinished() === undefined && socket.getPeerFinished() === undefined)
    await once(socket, 'secureConnect')
    assert.ok(socket.authorized && socket.getProtocol() === version)
    const client = inspectFinished(socket)
    const peer = await server.peerState()
    const expected = android ? 'ENOTSUP' : 'Buffer'
    assert.deepEqual(client, [expected, expected])
    assert.deepEqual(peer, [expected, expected])
    return { version, client, peer }
  } finally {
    socket?.destroy()
    server.close?.()
    if (socket) assert.ok(socket.getFinished() === null && socket.getPeerFinished() === null)
  }
}

export function finishedCases() {
  return ['TLSv1.2', 'TLSv1.3'].map(version => {
    const id = 'integration/tls-finished-' + version.slice(-3).replace('.', '')
    return {
      id, category: 'integration', mode: 'tls-loopback', filename: id + '.cjs',
      modules: ['node:tls'],
      apis: ['node:tls.TLSSocket.prototype.getFinished', 'node:tls.TLSSocket.prototype.getPeerFinished'],
      source: 'return (' + probe.toString() + ')(' + JSON.stringify(version) + ', ' + status.toString() + ', require)',
      platformReason: '握手完成后，原生客户端和服务端均返回 Finished 的 Buffer，Android 系统 TLS 不公开本端或对端的这些字节，两个方法均报告 ENOTSUP。',
    }
  })
}
