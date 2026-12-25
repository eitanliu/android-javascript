const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const tls = require('node:tls')
const crypto = require('node:crypto')
const { once } = require('node:events')
const compareTls = require('./tls-export.cjs')
const checkIdentity = require('./tls-identity.cjs')
const resume = require('./tls-resume.cjs')
const verifyRotation = require('./ticket-rotation.cjs')
const exchange = require('./http-exchange.cjs')
const observeStream = require('./http-stream.cjs')
const upload = require('./http-upload.cjs')
const fetchFailures = require('./fetch-failures.cjs')
const encoding = require('./fetch-encoding.cjs')
const workspace = require('./workspace.cjs')
const dnsWire = require('./dns-wire.cjs')

const folder = path.join(__dirname, '../contracts')
// trace_events 在原生 Node 退出时生成日志，放到构建目录。
const output = path.join(__dirname, '../../../build/node-audit')
fs.mkdirSync(output, { recursive: true })
process.chdir(output)
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const exits = path.join(__dirname, '../process-exit')

// 原生握手前后区分 undefined 和 null，连接期间只检查类型和两端对应关系。
test('finishedBeforeAndAfterHandshake', async () => {
  const socket = new tls.TLSSocket()
  assert.equal(socket.getFinished(), undefined)
  assert.equal(socket.getPeerFinished(), undefined)
  const closed = once(socket, 'close')
  socket.destroy()
  await closed
  assert.equal(socket.getFinished(), null)
  assert.equal(socket.getPeerFinished(), null)
})

for (const version of ['TLSv1.2', 'TLSv1.3']) {
  // 对照 Node.js 公开接口的真实返回值，不写入测试日志或跨进程传递。
  test('finishedBetweenPeers ' + version, { timeout: 10000 }, async t => {
    const { input } = require('./rsa-fixture.cjs').bundle()
    const pair = crypto.parsePKCS12(Buffer.from(input.bundle, 'base64'), { passphrase: 'fixture' })
    const cert = pair.certificate.toString()
    const key = pair.privateKey.export({ type: 'pkcs8', format: 'pem' })
    const options = { minVersion: version, maxVersion: version }
    const server = tls.createServer({ key, cert, ...options })
    t.after(() => server.close())
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const connected = once(server, 'secureConnection')
    const client = tls.connect({ ...options, host: '127.0.0.1', port: server.address().port, servername: 'fixture.test', ca: cert })
    t.after(() => client.destroy())
    const [[peer]] = await Promise.all([connected, once(client, 'secureConnect')])
    t.after(() => peer.destroy())
    for (const [local, remote] of [[client, peer], [peer, client]]) {
      const finished = local.getFinished()
      const received = remote.getPeerFinished()
      assert.ok(Buffer.isBuffer(finished) && Buffer.isBuffer(received))
      assert.ok(version === 'TLSv1.2' ? finished.length === 12 : [32, 48].includes(finished.length))
      assert.ok(finished.equals(received))
      assert.notEqual(finished, local.getFinished())
    }
  })

  // 同一原生客户端对照 TLS 和 HTTPS 各六次握手，覆盖轮换和切回。
  test('serverTicketRotation ' + version, { timeout: 20000 }, async t => {
    const { input } = require('./rsa-fixture.cjs').bundle()
    const pair = crypto.parsePKCS12(Buffer.from(input.bundle, 'base64'), { passphrase: 'fixture' })
    const cert = pair.certificate.toString()
    const key = pair.privateKey.export({ type: 'pkcs8', format: 'pem' })
    for (const https of [false, true]) {
      const api = https ? require('node:https') : tls
      const server = api.createServer({ key, cert, minVersion: version, maxVersion: version })
      const first = server.getTicketKeys()
      const states = []
      server.on('secureConnection', socket => {
        states.push(socket.isSessionReused())
        if (states.length === 2) server.setTicketKeys(crypto.randomBytes(48))
        if (states.length === 4) server.setTicketKeys(first)
        if (!https) socket.once('data', () => socket.end('ok'))
      })
      if (https) server.on('request', (_, response) => response.end('ok'))
      t.after(() => server.close())
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const actual = await verifyRotation(server.address().port, cert, version, https, 'fixture.test')
      assert.deepEqual(states, actual)
    }
  })

  // 对比同一服务的完整握手、两种恢复入口及无法使用的会话。
  test('tlsSessionReuse ' + version, { timeout: 15000 }, async t => {
    const { input } = require('./rsa-fixture.cjs').bundle()
    const pair = crypto.parsePKCS12(Buffer.from(input.bundle, 'base64'), { passphrase: 'fixture' })
    const cert = pair.certificate.toString()
    const key = pair.privateKey.export({ format: 'pem', type: 'pkcs8' })
    const serverStates = []
    const server = tls.createServer({ key, cert, minVersion: version, maxVersion: version }, peer => {
      serverStates.push(peer.isSessionReused())
      assert.ok(Buffer.isBuffer(peer.getSession()))
      peer.end('ok')
    })
    t.after(() => server.close())
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const clientStates = await resume(server.address().port, version, { ca: cert, servername: 'fixture.test' })
    assert.deepEqual(clientStates, serverStates)
    serverStates.length = 0
    server.on('secureConnection', () => {
      if (serverStates.length === 2) server.setTicketKeys(crypto.randomBytes(48))
    })
    const after = await resume.followRotation(server.address().port, version, { ca: cert, servername: 'fixture.test' })
    assert.deepEqual(after, [false, true, false, true])
    assert.deepEqual(after, serverStates)
  })
}

// 原生 --no-addons 对已安装扩展、缺失文件和加载失败后缓存作不同处理。
test('nativeAddonResolution', () => {
  const dir = fs.mkdtempSync(path.join(output, 'addons-'))
  try {
    const pkg = path.join(dir, 'node_modules/native-package')
    fs.mkdirSync(pkg, { recursive: true })
    fs.copyFileSync(path.join(__dirname, 'addon.cjs'), path.join(dir, 'entry.cjs'))
    fs.writeFileSync(path.join(dir, 'binding.node'), Buffer.of(255, 0, 1))
    fs.writeFileSync(path.join(pkg, 'index.node'), Buffer.of(0, 255, 2))
    fs.writeFileSync(path.join(dir, 'fallback.js'), 'module.exports = 42')
    const result = spawnSync(process.execPath, ['--no-addons', '-e', "require('./entry.cjs')().then(console.log)"], {
      encoding: 'utf8', cwd: dir, timeout: 5000,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), 'ok')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 原生解析器通过实际 UDP 和 TCP 接收同一个回环服务的响应，核实截断重查与超时尝试次数。
test('dnsWire', { timeout: 10000 }, async t => {
  const packet = require('dns-packet')
  const counts = { tcp: 0, timeout: 0 }
  function reply(input, udp) {
    const { id, questions } = packet.decode(input)
    const [{ name, type }] = questions
    const response = { type: 'response', id, questions, flags: packet.RECURSION_AVAILABLE }
    if (name === 'timeout.test') counts.timeout++
    if (name === 'timeout.test' || name === 'cancel.test') return
    if (name === 'example.test' && udp) response.flags |= packet.TRUNCATED_RESPONSE
    else if (name === 'missing.test') response.flags |= 3
    else response.answers = [{ name, type, data: '192.0.2.42', ttl: 30 }]
    return packet.encode(response)
  }
  const server = require('node:net').createServer(socket => {
    let data = Buffer.alloc(0)
    socket.on('data', bytes => {
      data = Buffer.concat([data, bytes])
      if (data.length < 2 || data.length < 2 + data.readUInt16BE(0)) return
      counts.tcp++
      const output = reply(data.subarray(2), false)
      const length = Buffer.alloc(2)
      length.writeUInt16BE(output.length)
      socket.end(Buffer.concat([length, output]))
    })
  })
  t.after(() => server.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  const socket = require('node:dgram').createSocket('udp4')
  t.after(() => socket.close())
  socket.on('message', (data, peer) => {
    const response = reply(data, true)
    if (response) socket.send(response, peer.port, peer.address)
  })
  socket.bind(port, '127.0.0.1')
  await once(socket, 'listening')
  assert.equal(await dnsWire('127.0.0.1:' + port), 'ok')
  assert.deepEqual(counts, { tcp: 1, timeout: 2 })
})

// 原生 Node 按真实路径命中工作区包的缓存、嵌套依赖和源码映射。
test('linkedWorkspace', () => {
  const dir = fs.mkdtempSync(path.join(output, 'workspace-'))
  try {
    for (const [name, text] of Object.entries(workspace.sources)) {
      const file = path.join(dir, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text)
    }
    for (const [alias, destination] of Object.entries(workspace.links)) {
      const file = path.join(dir, alias)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.symlinkSync(path.relative(path.dirname(file), path.join(dir, destination)), file)
    }
    assert.equal(require(dir), 'ok')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 检查 Node 客户端在写入结束之前真实发出头部和首段正文。
test('streamUploads', { timeout: 15000 }, async t => {
  const server = require('node:http').createServer()
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  for (const mode of ['stream', 'iterable', 'node', 'direct', 'flush', 'fixed', 'cancel']) {
    const head = Promise.withResolvers()
    const body = Promise.withResolvers()
    const exchange = once(server, 'request').then(async ([req, res]) => {
      head.resolve()
      assert.equal(req.url, '/' + mode)
      if (mode === 'fixed') assert.equal(req.headers['content-length'], '8')
      else assert.equal(req.headers['transfer-encoding'], 'chunked')
      const ended = once(req, 'close')
      const [first] = await once(req, 'data')
      assert.equal(first.toString(), 'Pi')
      const rest = []
      req.on('data', data => rest.push(data))
      body.resolve()
      if (mode === 'cancel') {
        await ended.catch(error => assert.equal(error.code, 'ECONNRESET'))
        assert.equal(req.aborted, true)
      } else {
        await once(req, 'end')
        assert.equal(Buffer.concat(rest).toString(), '你好')
        res.end('ok')
      }
    })
    const task = upload(origin, mode, stage => stage === 'headers' ? head.promise : body.promise)
    const [result] = await Promise.all([task, exchange])
    assert.equal(result, mode === 'cancel' ? 'cancelled' : 'ok')
  }
})

// 比较自动解压、手动协商、按需读取和中途取消，同时确认 http.get 保留原始字节。
test('fetchEncoding', { timeout: 15000 }, async t => {
  const server = require('node:http').createServer()
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  for (const [name, { bytes, encoding: format, split, accept }] of Object.entries(encoding.samples())) {
    const first = Promise.withResolvers()
    const peer = once(server, 'request').then(async ([req, res]) => {
      assert.equal(req.url, '/' + name)
      if (name !== 'node') assert.equal(req.headers['accept-encoding'], accept ?? 'gzip, deflate')
      const closed = once(res, 'close')
      res.writeHead(200, {
        'content-encoding': format, 'content-length': bytes.length, connection: 'close',
        'x-original-encoding': format, 'x-original-length': bytes.length,
      })
      if (split) {
        res.write(bytes.subarray(0, split))
        await first.promise
      }
      if (name === 'cancel' || name === 'discard') await closed
      else res.end(bytes.subarray(split))
    })
    const result = encoding.check(origin, name, first.resolve)
    assert.equal((await Promise.all([result, peer]))[0], 'ok', name)
  }
})

// 错误发生在连接、响应头或者正文阶段时，原生 fetch 和 http.get 返回不同的错误。
test('fetchFailures', { timeout: 10000 }, async t => {
  const net = require('node:net')
  const peer = net.createServer(socket => {
    socket.on('error', () => socket.destroy())
    socket.once('data', data => {
      const path = data.toString().split(' ')[1]
      if (path === '/truncated' || path === '/cancel') {
        socket.write('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 42\r\n\r\nabc')
      }
      if (path !== '/cancel') socket.end()
    })
  })
  t.after(() => peer.close())
  peer.listen(0, '127.0.0.1')
  await once(peer, 'listening')
  const closed = net.createServer().listen(0, '127.0.0.1')
  await once(closed, 'listening')
  const port = closed.address().port
  closed.close()
  await once(closed, 'close')
  assert.equal(await fetchFailures('http://127.0.0.1:' + peer.address().port, 'http://127.0.0.1:' + port), 'ok')
})

for (const secure of [false, true]) {
  // 验证分段交付、响应尾部、异常断流和取消在 HTTP 与 HTTPS 下的实际行为。
  test(secure ? 'httpsStream' : 'httpStream', { timeout: 15000 }, async t => {
    const settings = {}
    const identity = {}
    if (secure) {
      const { input } = require('./rsa-fixture.cjs').bundle()
      const pair = crypto.parsePKCS12(Buffer.from(input.bundle, 'base64'), { passphrase: 'fixture' })
      identity.cert = pair.certificate.toString()
      identity.key = pair.privateKey.export({ type: 'pkcs8', format: 'pem' })
      settings.ca = identity.cert
      settings.servername = 'fixture.test'
    }
    const transport = secure ? tls : require('node:net')
    const server = transport.createServer(identity)
    t.after(() => server.close())
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = (secure ? 'https' : 'http') + '://127.0.0.1:' + server.address().port
    for (const direct of [false, true]) {
      for (const mode of ['normal', 'truncated', 'destroy', 'cancel']) {
        const ready = Promise.withResolvers()
        const peer = once(server, secure ? 'secureConnection' : 'connection').then(async ([socket]) => {
          socket.on('error', () => socket.destroy())
          await once(socket, 'data')
          socket.write('HTTP/1.1 200 OK\r\nConnection: close\r\nX-Test: stream\r\n' +
            'Transfer-Encoding: chunked\r\nTrailer: X-End\r\n\r\n2\r\nPi\r\n')
          assert.equal(await ready.promise, 'Pi')
          if (mode === 'normal') socket.end('6\r\n你好\r\n0\r\nX-End: one\r\nX-End: two\r\n\r\n')
          else socket.end()
        })
        const [result] = await Promise.all([observeStream(origin, mode, direct, ready.resolve, settings), peer])
        assert.equal(result, 'ok')
      }
    }
  })
}

// 用回环 TCP 服务检查 Node 实际发送的代理凭据、请求行和重复字段。
test('httpExchange', { timeout: 10000 }, async t => {
  const records = []
  async function listen(route) {
    const server = require('node:net').createServer(socket => {
      let data = ''
      socket.on('data', bytes => {
        data += bytes.toString('latin1')
        const end = data.indexOf('\r\n\r\n')
        if (end < 0 || data.startsWith('REPORT') && data.length === end + 4) return
        records.push([route, data])
        socket.end('HTTP/1.1 200 OK\r\nX-Test: one\r\nx-test: two\r\n' +
          'Set-Cookie: a=1\r\nSet-Cookie: b=2\r\nContent-Type: text/plain\r\nContent-Type: test/value\r\n' +
          'Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n' +
          route.length + '\r\n' + route + '\r\n0\r\nX-Result: one\r\nX-Result: two\r\n\r\n')
      })
    })
    t.after(() => server.close())
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return '127.0.0.1:' + server.address().port
  }
  const origin = 'http://' + await listen('direct')
  const proxy = 'http://user:p%40ss@' + await listen('proxy')
  assert.equal(await exchange(origin, proxy), 'ok')
  assert.equal(records.length, 9)
  for (const [index, [route, data]] of records.entries()) {
    assert.doesNotMatch(data, /^Cookie:/im)
    if (!index) continue
    assert.ok(data.startsWith('REPORT ' + (route === 'proxy' ? origin : '') + '/check-' + (index - 1) + ' HTTP/1.1'))
    assert.equal(/^Proxy-Authorization: Basic dXNlcjpwQHNz$/im.test(data), route === 'proxy')
    assert.equal((data.match(/^X-Repeat:/gim) ?? []).length, 2)
  }
})

// 以原生子进程验证身份和实际 nice 值，避免改变测试运行器自身的调度。
test('processControl', () => {
  const source = "console.log(JSON.stringify(require(" + JSON.stringify(path.join(__dirname, 'process-control.cjs')) + ")))"
  const result = spawnSync(process.execPath, ['-e', source], { encoding: 'utf8', timeout: 5000 })
  assert.equal(result.status, 0, result.stderr)
  const [before, after] = JSON.parse(result.stdout)
  assert.equal(after, Math.min(19, before + 1))
})

// 核对客户端双向认证以及服务端在 ALPN 回调中选择的实际证书。
test('tlsClientIdentity', { timeout: 10000 }, async t => {
  function identity() {
    const { input } = require('./rsa-fixture.cjs').bundle()
    const pfx = Buffer.from(input.bundle, 'base64')
    const { certificate, privateKey } = crypto.parsePKCS12(pfx, { passphrase: 'fixture' })
    return { cert: certificate.toString(), key: privateKey.export({ format: 'pem', type: 'pkcs8' }) }
  }
  const service = identity()
  const client = identity()
  const expected = new crypto.X509Certificate(client.cert).fingerprint256
  const server = tls.createServer({ ...service, requestCert: true, ca: client.cert })
  t.after(() => server.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const peer = once(server, 'secureConnection').then(([socket]) => {
    assert.equal(socket.authorized, true)
    assert.equal(socket.getPeerX509Certificate().fingerprint256, expected)
    socket.end(Buffer.of(42))
  })
  const options = { servername: 'fixture.test', ca: service.cert }
  const result = await checkIdentity(server.address().port, options, client)
  assert.equal(result, expected)
  await peer
  const context = tls.createSecureContext(client)
  const selected = tls.createServer({
    ...service,
    ALPNCallback({ servername, protocols }) {
      assert.equal(servername, 'fixture.test')
      this.setKeyCert(context)
      return protocols[0]
    },
  }, socket => socket.end(Buffer.of(42)))
  t.after(() => selected.close())
  selected.listen(0, '127.0.0.1')
  await once(selected, 'listening')
  const channel = tls.connect({
    host: '127.0.0.1', port: selected.address().port, servername: 'fixture.test',
    ca: client.cert, ALPNProtocols: ['fixture'],
  })
  try {
    await once(channel, 'secureConnect')
    assert.equal(channel.getPeerX509Certificate().fingerprint256, expected)
    assert.equal(channel.alpnProtocol, 'fixture')
  } finally {
    channel.destroy()
  }
})

// 真实 npm 目录按模块条件加载，顶层等待必须先于任何模块副作用被拒绝。
test('requireSynchronousModules', async () => {
  const dir = fs.mkdtempSync(path.join(output, 'esm-'))
  try {
    for (const [name, data] of Object.entries(require('./module-sync.cjs'))) {
      const file = path.join(dir, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, data)
    }
    assert.equal(await require(path.join(dir, 'loader/check.cjs'))(), 'ok')
  } finally {
    delete globalThis.moduleRuns
    delete globalThis.sideRuns
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 区分脚本退出事件的有符号整数和系统进程的低八位状态。
test('signedExitCode', () => {
  for (const [value, expected] of [[-1, -1], [987, 987], [4294967295, -1]]) {
    const source = "process.on('exit', code => console.log(code)); process.exit(" + value + ")"
    const result = spawnSync(process.execPath, ['-e', source], { encoding: 'utf8', timeout: 5000 })
    assert.equal(result.stdout.trim(), String(expected))
    assert.equal(result.status, expected & 255)
  }
})

for (const version of ['TLSv1.2', 'TLSv1.3']) {
  // 仅使用本次运行生成的测试证书，分别对照客户端和服务端的应用协议数据。
  test('tls-export ' + version, { timeout: 10000 }, async t => {
    const { input } = require('./rsa-fixture.cjs').bundle()
    const pfx = Buffer.from(input.bundle, 'base64')
    const passphrase = 'fixture'
    const ca = crypto.parsePKCS12(pfx, { passphrase }).certificate.toString()
    const server = tls.createServer({ pfx, passphrase, minVersion: version, maxVersion: version, ALPNProtocols: ['runtime-test'] })
    t.after(() => server.close())
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const peer = once(server, 'secureConnection').then(([socket]) => {
      assert.equal(socket.alpnProtocol, 'runtime-test')
      const hash = crypto.createHash('sha256')
      const label = 'EXPORTER-android-runtime-test'
      hash.update(socket.exportKeyingMaterial(16, label))
      hash.update(socket.exportKeyingMaterial(24, label, Buffer.alloc(0)))
      hash.update(socket.exportKeyingMaterial(32, label, Buffer.of(3, 5, 7)))
      socket.write(Buffer.of(1))
      return hash.digest('base64')
    })
    const client = compareTls(server.address().port, { ca, servername: 'fixture.test' })
    const [expected, actual] = await Promise.all([peer, client])
    assert.ok(expected === actual)
  })
}

for (const name of fs.readdirSync(exits).filter(file => file.endsWith('.js'))) {
  // 每个退出脚本使用独立进程，避免退出回调或捕获器影响测试运行器。
  test(name, () => {
    const result = spawnSync(process.execPath, [path.join(exits, name)], { encoding: 'utf8', timeout: 5000 })
    const code = result.signal ? 128 + require('node:os').constants.signals[result.signal] : result.status
    assert.equal(code, Number(/-(\d+)\.js$/.exec(name)[1]), result.error?.message ?? result.stderr)
    if (name.startsWith('interrupt-')) assert.match(result.stderr, /KEYBOARD_INTERRUPT/)
  })
}
for (const name of fs.readdirSync(folder).filter(file => file.startsWith('parity-') && file.endsWith('.js'))) {
  // 原生进程执行与 Android 测试 APK 相同的断言，避免将本机隔离上下文误当作 Node 基线。
  test(name, async () => {
    const source = fs.readFileSync(path.join(folder, name), 'utf8')
    if (name === 'parity-child-process.js') {
      // 只在 Node 权限模型已明确禁用子进程时测试，所有入口都应在创建进程之前抛错。
      const program = 'if (process.permission.has("child")) process.exit(1); (async () => { ' + source +
        '\n })().then(() => process.stdout.write("done"))'
      const result = spawnSync(process.execPath, ['--permission', '-e', program], { encoding: 'utf8', timeout: 5000 })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, 'done')
      return
    }
    if (name === 'parity-platform.js') {
      // 只在禁用扩展的原生 Worker 中调用进程替换接口，主进程绝不执行该脚本。
      const program = '(async () => { ' + source + '\n })().then(() => require("node:worker_threads").parentPort.postMessage("done"))'
      const worker = 'new (require("node:worker_threads").Worker)(' + JSON.stringify(program) +
        ', { eval: true }).on("message", value => process.stdout.write(value))'
      const result = spawnSync(process.execPath, ['--no-addons', '-e', worker], { encoding: 'utf8', timeout: 5000 })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, 'done')
      return
    }
    if (name === 'parity-domain.js' || name === 'parity-domain-context.js' || name === 'parity-signals.js' ||
        name === 'parity-scheduling-surface.js' || name === 'parity-memory-module-register.js' ||
        name.startsWith('parity-memory-test-')) {
      // 独立进程隔离异常捕获器和信号监听，也避免外层 --test-name-pattern 过滤 run() 的内部测试。
      const script = '(async () => { ' + source + '\n })().then(() => process.stdout.write("done"))'
      const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000 })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, 'done')
      return
    }
    await new AsyncFunction('require', source)(require)
  })
}

const host = path.join(__dirname, '../host-contracts')
for (const name of fs.readdirSync(host).filter(file => file.endsWith('.js'))) {
  // 原生文件用例和 Android 仪器测试各使用独占的空目录。
  test(name, async () => {
    const source = fs.readFileSync(path.join(host, name), 'utf8')
    const dir = fs.mkdtempSync(path.join(output, 'host-'))
    try {
      process.chdir(dir)
      if (name.endsWith('-module-register.js')) {
        // 异步加载钩子在注册后持续生效，每例单独启动，避免改写后续用例的导入。
        const program = '(async () => { ' + source + '\n })().then(() => process.stdout.write("done"))'
        const result = spawnSync(process.execPath, ['-e', program], { encoding: 'utf8', timeout: 10000 })
        assert.equal(result.status, 0, result.error?.message ?? result.stderr)
        assert.equal(result.stdout, 'done')
      } else if (name === 'report-signal.js') {
        // 测试运行器会自行安装报告信号，单独启动普通 Node 进程核对默认状态和事件。
        const setup = "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url)\n"
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', setup + source], {
          encoding: 'utf8', timeout: 5000,
        })
        assert.equal(result.status, 0, result.error?.message ?? result.stderr)
      } else await new AsyncFunction('require', source)(require)
    } finally {
      process.chdir(output)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
}
