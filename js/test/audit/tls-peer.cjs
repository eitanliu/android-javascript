const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const tls = require('node:tls')
const { execFile } = require('node:child_process')
const { once } = require('node:events')
const { promisify } = require('node:util')
const { bundle } = require('./rsa-fixture.cjs')

// 只把一次性公开证书交给测试进程。私钥和握手状态各自留在原进程。
async function testSession() {
  const serial = process.argv[2]
  assert.ok(serial, 'Provide the target Android device serial')
  const run = promisify(execFile)
  async function adb(...args) {
    return (await run('adb', ['-s', serial, ...args], { timeout: 30000 })).stdout.trim()
  }
  const { input } = bundle({ loopback: true })
  const pair = crypto.parsePKCS12(Buffer.from(input.bundle, 'base64'), { passphrase: 'fixture' })
  const cert = pair.certificate
  const key = pair.privateKey.export({ type: 'pkcs8', format: 'pem' })
  const states = []
  const sockets = new Set()
  const server = tls.createServer({ key, cert: cert.toString(), minVersion: 'TLSv1.3' }, peer => {
    sockets.add(peer)
    peer.once('close', () => sockets.delete(peer))
    peer.on('error', () => peer.destroy())
    // 在收到客户端的单字节请求前不写应用数据。
    peer.once('data', data => {
      states.push([peer.getProtocol(), peer.isSessionReused(), data.toString('hex')])
      peer.end('ok')
    })
  })
  assert.equal(await adb('shell', 'getprop', 'ro.kernel.qemu'), '1', 'This test uses the Android emulator loopback alias')
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = String(server.address().port)
    const output = await adb('shell', 'am', 'instrument', '-w',
      '-e', 'class', 'com.eitanliu.javascript.TlsSessionTest#waitForSessionBeforeSending',
      '-e', 'tlsPeerPort', port, '-e', 'tlsPeerCertificate', cert.raw.toString('base64'),
      'com.eitanliu.javascript.test/androidx.test.runner.AndroidJUnitRunner')
    assert.match(output, /OK \(1 test\)/, output.slice(0, 500))
    assert.deepEqual(states, [['TLSv1.3', false, '07'], ['TLSv1.3', true, '07']])
    console.log('Android and Node.js negotiated TLS 1.3 with a full handshake and a resumed handshake.')
  } finally {
    for (const socket of sockets) socket.destroy()
    server.close()
  }
}

testSession().catch(error => {
  console.error(error)
  process.exitCode = 1
})
