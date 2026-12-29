// 两端逐个打开、等待和关闭同一个目标。随机端口与目标 ID 只传给本次测试的客户端。
async function exercise(resume) {
  const assert = require('node:assert/strict')
  const inspector = require('node:inspector')
  const promises = require('node:inspector/promises')
  assert.equal(inspector.open, promises.open)
  assert.equal(inspector.close, promises.close)
  assert.equal(inspector.url(), undefined)
  assert.throws(() => inspector.waitForDebugger(), { code: 'ERR_INSPECTOR_NOT_ACTIVE' })
  const values = []
  const local = new promises.Session()
  local.connect()
  try {
    const { result: held } = await local.post('Runtime.evaluate', { expression: '({ value: 42 })' })
    const first = inspector.open(0, '127.0.0.1')
    assert.equal(Object.getPrototypeOf(first), null)
    assert.equal(typeof first[Symbol.dispose], 'function')
    assert.equal(promises.url(), inspector.url())
    assert.throws(() => promises.open(0, '127.0.0.1'), { code: 'ERR_INSPECTOR_ALREADY_ACTIVATED' })
    const pending = resume(inspector.url())
    assert.equal(inspector.waitForDebugger(), undefined)
    values.push(await pending)
    assert.equal(inspector.close(), undefined)
    assert.equal(promises.url(), undefined)

    promises.open(0, '127.0.0.1')
    const second = resume(promises.url())
    assert.equal(promises.waitForDebugger(), undefined)
    values.push(await second)
    assert.equal(promises.close(), undefined)
    assert.equal(inspector.url(), undefined)

    const disposable = inspector.open(0, '127.0.0.1')
    assert.equal(disposable[Symbol.dispose](), undefined)
    assert.equal(inspector.url(), undefined)
    promises.open(0, '127.0.0.1')
    assert.equal(disposable[Symbol.dispose](), undefined)
    assert.equal(promises.url(), undefined)
    // 关闭回环端点不应使本地 Session 丢失已持有的脚本对象。
    const { result } = await local.post('Runtime.callFunctionOn', {
      objectId: held.objectId, functionDeclaration: 'function () { return this.value }',
    })
    assert.equal(result.value, 42)
    assert.deepEqual(values, [42, 42])
    return { values, closed: true }
  } finally {
    local.disconnect()
    inspector.close()
  }
}

// 原生 waitForDebugger 阻塞执行线程。独立子进程负责目标，父进程只接收这个目标的回环地址和检查结果。
async function reference(require, run) {
  const { spawn } = require('node:child_process')
  const { once } = require('node:events')
  const program = '(' + run.toString() + ')(url => new Promise(resolve => {' +
    'process.once("message", resolve); process.send({ url })' +
    '})).then(value => process.send({ value }, () => process.disconnect()), ' +
    'error => process.send({ error: error.code || error.name }, () => process.disconnect()))'
  // 原生调试器会把随机目标 URL 写到标准错误，测试协议只使用 IPC，不采集该地址。
  const child = spawn(process.execPath, ['-e', program], {
    env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], timeout: 12000,
  })
  const exit = once(child, 'exit')
  let socket
  try {
    const messages = require('node:events').on(child, 'message', { close: ['exit'] })
    for await (const [message] of messages) {
      if (message.error) throw Error('Inspector reference failed: ' + message.error)
      if (message.value) {
        const [code] = await exit
        if (code !== 0) throw Error('Inspector reference exited abnormally')
        return message.value
      }
      const url = new URL(message.url)
      if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || !url.port || !/^\/[0-9a-f-]{36}$/.test(url.pathname)) {
        throw Error('Unexpected inspector endpoint')
      }
      socket = new WebSocket(url)
      await once(socket, 'open')
      async function post(id, method, params = {}) {
        const incoming = once(socket, 'message')
        socket.send(JSON.stringify({ id, method, params }))
        const [event] = await incoming
        const response = JSON.parse(event.data)
        if (response.id !== id || response.error) throw Error('Inspector command failed: ' + method)
        return response.result
      }
      await post(1, 'Runtime.runIfWaitingForDebugger')
      const { result } = await post(2, 'Runtime.evaluate', { expression: '6 * 7' })
      const closed = once(socket, 'close')
      socket.close()
      await closed
      child.send(result.value)
    }
    throw Error('Inspector reference closed without a result')
  } finally {
    socket?.close()
    if (child.exitCode === null) child.kill()
  }
}

export function inspectorModeCases() {
  const apis = ['node:inspector', 'node:inspector/promises'].flatMap(module =>
    ['open', 'close', 'url', 'waitForDebugger'].map(method => module + '.' + method))
  return [{
    id: 'behavior/inspector-loopback',
    filename: 'behavior/inspector-loopback.cjs',
    category: 'behavior',
    mode: 'inspector-loopback',
    modules: ['node:inspector', 'node:inspector/promises'],
    apis,
    verifiedApis: apis,
    verificationTypes: Object.fromEntries(apis.map(api => [api, 'call'])),
    source: 'const exercise = ' + exercise.toString() + '\n' +
      'if (typeof host !== "undefined") return await exercise(host.resumeInspector)\n' +
      'return await (' + reference.toString() + ')(require, exercise)',
  }]
}
