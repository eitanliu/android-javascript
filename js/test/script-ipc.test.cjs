const assert = require('node:assert/strict')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')

// 只交换线上的字符串，不能在两个独立沙箱间直接传递对象。
function queue() {
  const data = []
  const readers = []
  let closed = false
  return {
    receive() {
      if (data.length) return data.shift()
      if (closed) return null
      return new Promise(resolve => readers.push(resolve))
    },
    send(frame) {
      if (frame === null) {
        closed = true
        for (const resolve of readers.splice(0)) resolve(null)
        return
      }
      if (closed) throw Error('EPIPE')
      assert.equal(typeof frame, 'string')
      if (readers.length) readers.shift()(frame)
      else data.push(frame)
    },
  }
}

// 仅允许指定的脚本入口，不使用真实可执行程序或系统描述符。
async function run(t, childSource, parentSource) {
  const inbound = queue()
  const outbound = queue()
  const status = Promise.withResolvers()
  function disconnect() {
    inbound.send(null)
    outbound.send(null)
  }
  let launched = false
  let released = false
  async function childTransport(id, operation, value, frame) {
    if (operation === 'start') {
      assert.equal(value.file, '/android-javascript')
      assert.deepEqual(value.stdio, ['ignore', 'ignore', 'ignore', 'ipc'])
      if (value.args[0] !== './script.cjs') throw Object.assign(Error('EACCES'), { code: 'EACCES' })
      const child = await sandbox({ 'script.cjs': childSource }, {
        command: () => ({ ...value, ipc: true }),
        ipcSend: item => item === null ? disconnect() : outbound.send(item),
        ipcReceive: inbound.receive,
      }, { scriptCommand: true })
      t.after(child.close)
      launched = true
      child('return await startCommand()', true).catch(error => {
        if (error.exitCode === undefined) throw error
        return error.exitCode
      }).then(result => {
        disconnect()
        status.resolve(Number(result))
      }, status.reject)
      return null
    }
    if (operation === 'ipcSend') return frame === null ? disconnect() : inbound.send(frame)
    if (operation === 'ipcReceive') return outbound.receive()
    if (operation === 'wait') return status.promise
    if (operation === 'release') {
      released = true
      return
    }
    throw Error('Unexpected child operation: ' + operation)
  }
  const parent = await sandbox({}, {}, { childProcesses: true, childTransport })
  t.after(parent.close)
  const value = await parent(`
    const { fork } = require('node:child_process')
    const { once } = require('node:events')
    const assert = require('node:assert/strict')
    const options = { stdio: 'ignore', execArgv: [], env: {} }
    ${parentSource}
  `, true)
  assert.equal(released, true)
  return [launched, JSON.parse(value)]
}

// 监听器注册晚于首条消息，之后连续收发并在子脚本自然退出前交付全部尾帧。
test('scriptIpcDrainsBeforeExit', { timeout: 5000 }, async t => {
  const actual = await run(t, `
    process.send('ready')
    process.once('message', count => {
      for (let index = 0; index < count; index++) process.send(index)
      process.send(null)
    })
  `, `
    const child = fork('./script.cjs', options)
    const trace = []
    child.once('spawn', () => trace.push('spawn'))
    child.on('disconnect', () => trace.push(['disconnect', child.connected, child.exitCode]))
    child.once('exit', (status, signal) => trace.push(['exit', status, signal]))
    const closed = once(child, 'close')
    await new Promise(resolve => setImmediate(resolve))
    const [first] = await once(child, 'message')
    assert.equal(first, 'ready')
    const data = []
    child.on('message', msg => data.push(msg))
    assert.equal(child.send(120), true)
    await closed
    assert.deepEqual(data, [...Array.from({ length: 120 }, (_, i) => i), null])
    return trace
  `)
  assert.deepEqual(actual, [true, ['spawn', ['disconnect', false, null], ['exit', 0, null]]])
})

// 显式退出也须传完之前两次 send，disconnect 不能抢先关闭宿主端口。
test('scriptIpcDrainsBeforeExplicitExit', { timeout: 5000 }, async t => {
  for (const disconnect of [false, true]) {
    const actual = await run(t, `
      process.send('first')
      process.send('last')
      if (${disconnect}) process.disconnect()
      process.exit(7)
    `, `
      const child = fork('./script.cjs', options)
      const seen = []
      child.on('message', message => seen.push(message))
      const [code] = await once(child, 'close')
      return [code, seen]
    `)
    assert.deepEqual(actual, [true, [7, ['first', 'last']]])
  }
})

// advanced 模式保留循环引用和嵌套 bigint；对象在发送时编码，后续变更不能影响已提交的数据。
test('scriptIpcAdvancedAndClosedChannel', { timeout: 5000 }, async t => {
  const actual = await run(t, `
    process.once('message', message => process.send(message, () => process.disconnect()))
  `, `
    const child = fork('./script.cjs', { ...options, serialization: 'advanced' })
    const value = { map: new Map([[1, 42n]]), bytes: Uint8Array.of(1, 2) }
    value.self = value
    assert.throws(() => child.send('a', {}), { code: 'ERR_INVALID_HANDLE_TYPE' })
    const closed = once(child, 'close')
    const response = once(child, 'message')
    child.send(value)
    value.bytes.fill(9)
    const [reply] = await response
    assert.equal(reply.self, reply)
    assert.deepEqual(reply.bytes, Uint8Array.of(1, 2))
    assert.equal(reply.map.get(1), 42n)
    await closed
    const error = await new Promise(resolve => assert.equal(child.send('late', resolve), false))
    return [child.connected, child.channel, error.code]
  `)
  assert.deepEqual(actual, [true, [false, null, 'ERR_IPC_CHANNEL_CLOSED']])
})

// 未获宿主批准的请求不能启动脚本，不能发出 spawn 或伪造 exit。
test('scriptIpcDeniedEntry', { timeout: 5000 }, async t => {
  const actual = await run(t, '', `
    const child = fork('./other.cjs', options)
    const trace = []
    child.on('spawn', () => trace.push('spawn'))
    child.on('error', error => trace.push(error.code))
    child.on('exit', () => trace.push('exit'))
    await new Promise(resolve => child.once('close', resolve))
    return [trace, child.connected]
  `)
  assert.deepEqual(actual, [false, [['EACCES'], false]])
})
