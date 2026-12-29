import { once } from 'node:events'
import { createHash, parsePKCS12 } from 'node:crypto'
import { createServer } from 'node:tls'
import { finishedCases } from './tls-finished.mjs'

// 原生端复用回环测试的一次性证书。只在客户端当前连接信任该证书，连接和监听都限定在 IPv4 回环。
export async function openReferencePeer(version) {
  const { default: fixture } = await import('../test/audit/rsa-fixture.cjs')
  const { input } = fixture.bundle()
  const pfx = Buffer.from(input.bundle, 'base64')
  const passphrase = 'fixture'
  const ca = parsePKCS12(pfx, { passphrase }).certificate.toString()
  const server = createServer({
    pfx, passphrase, minVersion: version, maxVersion: version, ALPNProtocols: ['runtime-test'],
  })
  let connected
  server.on('secureConnection', socket => {
    connected = socket
    socket.on('error', () => socket.destroy())
    const label = 'EXPORTER-android-runtime-test'
    const expected = createHash('sha256')
      .update(socket.exportKeyingMaterial(16, label))
      .update(socket.exportKeyingMaterial(24, label, Buffer.alloc(0)))
      .update(socket.exportKeyingMaterial(32, label, Buffer.of(3, 5, 7)))
      .digest()
    let received = Buffer.alloc(0)
    socket.on('data', chunk => {
      received = Buffer.concat([received, chunk])
      if (received.length < expected.length) return
      const match = socket.getProtocol() === version && socket.alpnProtocol === 'runtime-test' && received.equals(expected)
      socket.end(Buffer.of(match ? 1 : 0))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    port: server.address().port,
    options: { ca, servername: 'fixture.test' },
    close() {
      connected?.destroy()
      server.close()
    },
  }
}

function contract(version) {
  return `
    const assert = require('node:assert/strict')
    const { once } = require('node:events')
    const { createHash } = require('node:crypto')
    const https = require('node:https')
    const tls = require('node:tls')
    const version = '${version}'
    const peer = typeof globalThis.host?.tlsTestPort === 'function'
      ? { port: await globalThis.host.tlsTestPort() }
      : await (await import('./tls-modes.mjs')).openReferencePeer(version)
    const agent = new https.Agent({ maxCachedSessions: 0 })
    try {
      const socket = agent.createConnection({
        host: '127.0.0.1', port: peer.port, ...peer.options,
        minVersion: version, maxVersion: version, ALPNProtocols: ['first', 'runtime-test'],
      })
      try {
        await once(socket, 'secureConnect')
        assert.ok(socket instanceof tls.TLSSocket)
        assert.equal(socket.authorized, true)
        assert.equal(socket.getProtocol(), version)
        assert.equal(socket.alpnProtocol, 'runtime-test')
        const label = 'EXPORTER-android-runtime-test'
        const input = Uint8Array.of(0, 3, 5, 7, 0)
        const parts = [
          socket.exportKeyingMaterial(16, label),
          socket.exportKeyingMaterial(24, label, Buffer.alloc(0)),
          socket.exportKeyingMaterial(32, label, new DataView(input.buffer, 1, 3)),
        ]
        assert.ok(parts.every(value => Buffer.isBuffer(value)))
        assert.deepEqual(parts.map(value => value.length), [16, 24, 32])
        // 回环对端只回传比较结果。导出值和摘要都不进入标准流、断言详情或报告。
        const reply = once(socket, 'data')
        socket.write(createHash('sha256').update(Buffer.concat(parts)).digest())
        const [answer] = await reply
        assert.ok(answer.length === 1 && answer[0] === 1, 'TLS peer did not confirm matching exporter output')
        return { version, authorized: true, matched: true }
      } finally {
        socket.destroy()
      }
    } finally {
      agent.destroy()
      peer.close?.()
    }
  `
}

export function tlsModeCases() {
  return ['TLSv1.2', 'TLSv1.3'].map(version => {
    const id = 'integration/tls-agent-export-' + version.slice(-3).replace('.', '')
    const verificationTypes = {
      'node:https.Agent.prototype.createConnection': 'call',
      'node:tls.TLSSocket.prototype.exportKeyingMaterial': 'call',
    }
    const apis = Object.keys(verificationTypes)
    return {
      id, category: 'integration', mode: 'tls-loopback', filename: id + '.cjs',
      source: contract(version), modules: ['node:https', 'node:tls'],
      apis, verifiedApis: apis, verificationTypes,
    }
  }).concat(finishedCases())
}
