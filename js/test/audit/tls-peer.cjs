const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const tls = require('node:tls')
const { execFile, spawn } = require('node:child_process')
const { once } = require('node:events')
const { createInterface } = require('node:readline')
const { promisify } = require('node:util')
const { bundle } = require('./rsa-fixture.cjs')
const verifyRotation = require('./ticket-rotation.cjs')

async function testServer(serial, adb) {
  const device = spawn('adb', [
    '-s', serial, 'shell', 'am', 'instrument', '-w',
    '-e', 'class', 'com.eitanliu.javascript.TlsServerSessionTest#rotateTicketContexts',
    '-e', 'tlsPeer', 'node', 'com.eitanliu.javascript.test/androidx.test.runner.AndroidJUnitRunner',
  ], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 90000 })
  const result = once(device, 'close')
  const cases = []
  let done = false
  for await (const line of createInterface({ input: device.stdout })) {
    const match = /^TLS_PEER (tls|https) (TLSv1\.[23]) (\d+) ([a-zA-Z0-9+/=]+)$/.exec(line)
    if (!match) {
      if (line.includes('OK (1 test)')) done = true
      if (line.includes('Error in ') || line.includes('Exception:')) console.error(line.slice(0, 180))
      continue
    }
    const [, protocol, version, remote, base64] = match
    const certificate = new crypto.X509Certificate(Buffer.from(base64, 'base64'))
    const local = await adb('forward', '--no-rebind', 'tcp:0', 'tcp:' + remote)
    assert.match(local, /^\d+$/)
    try {
      await verifyRotation(+local, certificate.toString(), version, protocol === 'https')
      cases.push(protocol + ' ' + version)
    } finally {
      const rules = await adb('forward', '--list')
      if (rules.split('\n').some(line => line.trim().split(/\s+/).join(' ') === serial + ' tcp:' + local + ' tcp:' + remote)) {
        await adb('forward', '--remove', 'tcp:' + local)
      }
    }
  }
  assert.equal((await result)[0], 0)
  assert.equal(done, true)
  assert.deepEqual(cases, ['tls TLSv1.2', 'https TLSv1.2', 'tls TLSv1.3', 'https TLSv1.3'])
  console.log('Node.js verified 24 handshakes with TLS and HTTPS servers in the Android system engine.')
}

// 只把一次性公开证书交给测试进程。私钥和握手状态各自留在原进程。
async function testSession() {
  const serial = process.argv[2]
  assert.ok(serial, 'Provide the target Android device serial')
  const run = promisify(execFile)
  async function adb(...args) {
    return (await run('adb', ['-s', serial, ...args], { timeout: 45000 })).stdout.trim()
  }
  const { input } = bundle({ loopback: true })
  const pair = crypto.parsePKCS12(Buffer.from(input.bundle, 'base64'), { passphrase: 'fixture' })
  const cert = pair.certificate
  const key = pair.privateKey.export({ type: 'pkcs8', format: 'pem' })
  const states = []
  const sockets = new Set()
  let attempts = 0
  let connected = 0
  const server = tls.createServer({ key, cert: cert.toString(), minVersion: 'TLSv1.3' }, peer => {
    connected++
    sockets.add(peer)
    peer.once('close', () => sockets.delete(peer))
    peer.on('error', () => peer.destroy())
    // 在收到客户端的单字节请求前不写应用数据。
    peer.once('data', data => {
      states.push([peer.getProtocol(), peer.isSessionReused(), data.toString('hex')])
      peer.end('ok')
    })
  })
  server.on('connection', () => { attempts++ })
  assert.equal(await adb('shell', 'getprop', 'ro.kernel.qemu'), '1', 'This test uses the Android emulator loopback alias')
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = String(server.address().port)
    const output = await adb('shell', 'am', 'instrument', '-w',
      '-e', 'class', 'com.eitanliu.javascript.TlsSessionTest#waitForSessionBeforeSending',
      '-e', 'tlsPeerPort', port, '-e', 'tlsPeerCertificate', cert.raw.toString('base64'),
      'com.eitanliu.javascript.test/androidx.test.runner.AndroidJUnitRunner')
    const progress = 'TCP connections: ' + attempts + ', TLS handshakes: ' + connected + ', requests: ' + states.length
    assert.match(output, /OK \(1 test\)/, progress + '\n' + output.slice(0, 500))
    assert.equal(connected, 2)
    assert.deepEqual(states, [['TLSv1.3', false, '07'], ['TLSv1.3', true, '07']])
    console.log('Android and Node.js negotiated TLS 1.3 with a full handshake and a resumed handshake.')
  } finally {
    for (const socket of sockets) socket.destroy()
    server.close()
  }
  await testServer(serial, adb)
}

testSession().catch(error => {
  console.error(error)
  process.exitCode = 1
})
