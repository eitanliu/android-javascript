const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const loopback = require('./loopback.cjs')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')

// 只向本次授权产生的回环地址发送命令，使用真实 WebSocket 报文验证对象生存期和通知。
async function exercise(port, resumed) {
  const base = 'http://127.0.0.1:' + port
  const [target] = await (await fetch(base + '/json/list')).json()
  const version = await (await fetch(base + '/json/version')).json()
  assert.equal(version['Protocol-Version'], '1.1')
  assert.equal(target.type, 'node')
  assert.match(target.id, /^[a-f\d-]{36}$/)
  const url = 'ws://127.0.0.1:' + port + '/' + target.id
  assert.equal(target.webSocketDebuggerUrl, url)
  const socket = new WebSocket(url)
  const closed = once(socket, 'close')
  try {
    await once(socket, 'open')
    let sequence = 0
    const pending = new Map()
    const events = []
    socket.onmessage = event => {
      const message = JSON.parse(event.data)
      if (message.method) events.push(message)
      else {
        pending.get(message.id)?.(message)
        pending.delete(message.id)
      }
    }
    function post(method, params = {}) {
      const id = ++sequence
      return new Promise(resolve => {
        pending.set(id, resolve)
        socket.send(JSON.stringify({ id, method, params }))
      })
    }
    assert.deepEqual((await post('Runtime.runIfWaitingForDebugger')).result, {})
    await resumed()
    await post('Runtime.enable')
    assert.ok(events.some(event => event.method === 'Runtime.executionContextCreated'))
    const value = await post('Runtime.evaluate', { expression: '({ item: 42 })', objectGroup: 'check' })
    const objectId = value.result.result.objectId
    const fields = await post('Runtime.getProperties', { objectId, ownProperties: true })
    assert.equal(fields.result.result.find(item => item.name === 'item').value.value, 42)
    await post('Runtime.releaseObjectGroup', { objectGroup: 'check' })
    assert.equal((await post('Runtime.getProperties', { objectId })).error.code, -32000)
    assert.equal((await post('Missing.unknown')).error.code, -32601)
    await post('Console.enable')
    await post('Runtime.evaluate', { expression: 'console.log("loopback-event", 7)' })
    assert.ok(events.some(event => event.method === 'Console.messageAdded' &&
      event.params.message.text === 'loopback-event 7'))
    assert.ok(events.some(event => event.method === 'Runtime.consoleAPICalled' &&
      event.params.args[0]?.value === 'loopback-event'))
    const large = 'a'.repeat(68001)
    assert.equal((await post('Runtime.evaluate', { expression: JSON.stringify(large) })).result.result.value, large)
  } finally {
    socket.close(1000, 'done')
  }
  const [event] = await closed
  assert.equal(event.code, 1005)
  return url
}

// 参考进程只在本机动态端口等待测试客户端，关闭后进程自然退出。
test('nativeInspectorLoopback', { timeout: 15000 }, async t => {
  const source = `
    const api = require('node:inspector')
    const other = require('node:inspector/promises')
    const handle = api.open(0, '127.0.0.1')
    process.send(process.debugPort)
    other.waitForDebugger()
    process.send('resumed')
    process.once('message', () => {
      handle[Symbol.dispose]()
      other.close()
      process.send(typeof api.url())
      process.disconnect()
    })
  `
  const child = spawn(process.execPath, ['-e', source], {
    env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], timeout: 12000,
  })
  t.after(() => {
    if (child.exitCode === null) child.kill()
  })
  const exit = once(child, 'exit')
  const [port] = await once(child, 'message')
  const ready = once(child, 'message')
  await exercise(port, async () => assert.equal((await ready)[0], 'resumed'))
  const disposed = once(child, 'message')
  child.send('stop')
  assert.equal((await disposed)[0], 'undefined')
  assert.deepEqual(await exit, [0, null])
})

// 没有授权时不会触及监听端口。单独授权的调试监听不能被普通 net 服务借用。
test('inspectorLoopbackRequiresGrant', async t => {
  for (const granted of [false, true]) {
    const host = loopback(t)
    const run = await sandbox({}, {}, {
      inspectorTransport: host.transport, inspectorLoopback: granted ? { port: 0 } : undefined,
    })
    t.after(run.close)
    assert.equal(await run(`
      const inspector = require('node:inspector')
      const assert = require('node:assert/strict')
      const { once } = require('node:events')
      assert.equal(inspector.url(), undefined)
      assert.throws(() => inspector.waitForDebugger(), { code: 'ERR_INSPECTOR_NOT_ACTIVE' })
      assert.throws(() => inspector.open(0, '0.0.0.0'), { code: 'ERR_ACCESS_DENIED' })
      assert.throws(() => inspector.open(9229, '127.0.0.1'), { code: 'ERR_ACCESS_DENIED' })
      if (!${granted}) assert.throws(() => inspector.open(0, '127.0.0.1'), { code: 'ERR_ACCESS_DENIED' })
      const server = require('node:net').createServer()
      const denied = once(server, 'error')
      server.listen(0, '127.0.0.1')
      assert.equal((await denied)[0].code, 'EACCES')
      return 'ok'
    `, true), 'ok')
    assert.equal(host.listeners.size, 0)
  }
})

// 等待只在调试端发出恢复命令后结束，两个入口观察同一个 URL；dispose 不依赖再次调用 close。
test('runtimeInspectorLoopback', { timeout: 15000 }, async t => {
  const host = loopback(t)
  const run = await sandbox({}, {}, { inspectorLoopback: { port: 0 }, inspectorTransport: host.transport })
  t.after(run.close)
  const result = run(`
    const api = require('node:inspector')
    const other = require('node:inspector/promises')
    globalThis.disposable = api.open(0, '127.0.0.1', true)
    const duplicate = []
    try { other.open(0, '127.0.0.1') } catch (error) { duplicate.push(error.code) }
    return [Object.getPrototypeOf(disposable) === null, api.url(), other.url(), duplicate, process.debugPort]
  `, true)
  const port = await Promise.race([host.listening, result])
  const base = 'http://127.0.0.1:' + port
  const invalid = await fetch(base + '/json', { headers: { Origin: 'https://unrelated.invalid' } })
  assert.equal(invalid.status, 403)
  let value
  const url = await exercise(port, async () => { value = JSON.parse(await result) })
  assert.deepEqual(value, [true, url, url, ['ERR_INSPECTOR_ALREADY_ACTIVATED'], port])
  assert.equal(await run(`
    globalThis.disposable[Symbol.dispose]()
    return typeof require('node:inspector').url()
  `, true), 'undefined')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.listeners.size, 0)
  assert.equal(host.sockets.size, 0)
  await assert.rejects(fetch(base + '/json'))
})
