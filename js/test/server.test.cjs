const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const assert = require('node:assert/strict')
const sandbox = require('./sandbox.cjs')
const loopback = require('./loopback.cjs')

// 原样运行项目的八项对照断言，原生 Node.js 与打包脚本使用相同输入。
test('nativeServerApi', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'contracts/serverApi.js'), 'utf8')
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  await new AsyncFunction('require', source)(require)
  const run = await sandbox()
  assert.equal(await run(source, true), 'ok')
})

// 保留各表达式的原始类型，将八项结果直接与当前执行测试的 Node.js 比较。
test('eightNodeResults', async () => {
  function probe(require) {
    const net = require('net')
    return {
      hasSubscribers: require('diagnostics_channel').hasSubscribers('unused'),
      resolved: require('url').resolve('https://example.com/a', '/b'),
      netServer: typeof net.Server,
      netFactory: typeof net.createServer,
      netListen: typeof net.createServer().listen,
      tlsFactory: typeof require('tls').createServer,
      httpFactory: typeof require('http').createServer,
      httpsFactory: typeof require('https').createServer,
    }
  }
  const run = await sandbox()
  assert.deepEqual(JSON.parse(await run('(' + probe + ')(require)')), probe(require))
})

// 纯 TCP 关闭后为 null。同一实例先监听管道再监听 TCP 时，活动地址优先，关闭后恢复管道名。
test('serverAddressFollowsTransport', async t => {
  async function verify(require, pipe) {
    const assert = require('node:assert/strict')
    const { once } = require('node:events')
    const server = require('node:net').createServer()
    try {
      for (const name of [null, pipe]) {
        if (name) {
          server.listen(name)
          await once(server, 'listening')
          await server[Symbol.asyncDispose]()
        }
        assert.equal(server.address(), name)
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        assert.equal(server.address().address, '127.0.0.1')
        assert.ok(server.address().port > 0)
        await server[Symbol.asyncDispose]()
        assert.equal(server.address(), name)
      }
    } finally {
      if (server.listening) await server[Symbol.asyncDispose]()
    }
    return 'ok'
  }
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'server-address-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  assert.equal(await verify(require, path.join(dir, 'server.sock')), 'ok')
  const run = await sandbox({}, {}, { memoryFileSystem: true, socketTransport: loopback(t).transport })
  t.after(run.close)
  assert.equal(await run('return await (' + verify + ')(require, "server.sock")', true), 'ok')
})

// 创建对象不需要权限，未授权的 listen 不能产生监听地址。
test('listenPermission', async () => {
  const run = await sandbox()
  for (const name of ['net', 'tls', 'http', 'https']) {
    const state = await run(`
      const server = require('${name}').createServer()
      const code = await new Promise(resolve => {
        server.once('error', error => resolve(error.code))
        server.listen(0, '127.0.0.1')
      })
      ;[code, server.listening, server.address()]
    `, true)
    assert.equal(state, '["EACCES",false,null]')
  }
})
