const assert = require('node:assert/strict')
const { once } = require('node:events')
const net = require('node:net')
const { test } = require('node:test')
const { connectionEndpoint } = require('../compat/connection-endpoint.mjs')
const sandbox = require('./sandbox.cjs')

// 两端在构造时安装策略。后续事件记录实际接收的地址、失败对象和已尝试列表。
async function observe(require, port, candidates, denied, cancel, onlyConnect) {
  const { BlockList, Socket } = require('node:net')
  const blockList = new BlockList()
  for (const { address, family } of candidates) {
    if (denied.includes(family)) blockList.addAddress(address, 'ipv' + family)
  }
  const controller = new AbortController()
  const options = { blockList, signal: controller.signal }
  const client = new Socket(onlyConnect ? {} : options)
  const trace = []
  const failures = []
  const closed = new Promise(resolve => client.once('close', failed => {
    trace.push(['close', failed, client.autoSelectFamilyAttemptedAddresses])
    resolve()
  }))
  client.on('lookup', (error, address, family) => trace.push(['lookup', address, family]))
  client.on('connectionAttempt', (address, port, family) => trace.push(['attempt', address, family]))
  client.on('connectionAttemptFailed', (address, port, family, error) => {
    failures.push(error)
    trace.push(['failed', address, family, error.code, error.message])
  })
  client.on('error', error => {
    trace.push(['error', error.name, error.code, error.message, error.cause,
      error.errors?.map(item => failures.indexOf(item))])
  })
  client.on('connect', () => {
    trace.push(['connect', client.remoteAddress])
    client.destroy()
  })
  client.connect({
    ...options, host: 'localhost', port, autoSelectFamily: true,
    lookup(host, settings, callback) {
      if (host !== 'localhost' || !settings.all) throw Error('Unexpected lookup')
      process.nextTick(callback, null, candidates)
    },
  })
  if (cancel) controller.abort('cancelled by caller')
  await closed
  return JSON.stringify(trace)
}

// 桥只接受自建的回环目标，等待确认后才实际拨号。未放行的候选不能产生任何网络连接。
async function compare(t, versions, denied, allowed, cancel = false, onlyConnect = false) {
  const candidates = []
  let port = 0
  for (const family of versions) {
    const endpoint = await connectionEndpoint(require, family, port, true)
    t.after(endpoint.close)
    port = endpoint.port
    candidates.push({ address: endpoint.address, family })
  }
  const calls = []
  let peer
  async function socketTransport(action, host, targetPort, protocol, family, timeout, ...args) {
    if (action === 'close') {
      peer?.destroy()
      return
    }
    assert.deepEqual([action, host, targetPort, protocol, family], ['connect', 'localhost', port, 'TCP', 0])
    assert.deepEqual(args.at(-2), candidates.map(item => item.address))
    const progress = args.at(-1)
    for (const { address, family } of candidates) {
      const proceed = await progress({ address, family, multiple: candidates.length > 1, confirm: true })
      if (!proceed) continue
      calls.push(family)
      assert.ok(allowed.includes(family))
      peer = net.connect({ host: address, port, family })
      await once(peer, 'connect')
      return { id: 1, address: peer.remoteAddress, port: peer.remotePort, family: peer.remoteFamily }
    }
    throw Object.assign(new Error('Blocked'), { code: 'ERR_IP_BLOCKED' })
  }
  const run = await sandbox({}, {}, { socketTransport })
  t.after(run.close)
  const args = [port, candidates, denied, cancel, onlyConnect]
  const expected = JSON.parse(await observe(require, ...args))
  const actual = JSON.parse(await run('return await (' + observe + ')(require, ...' + JSON.stringify(args) + ')', true))
  assert.deepEqual(actual, expected)
  assert.deepEqual(calls, allowed)
}

// 单地址先通知尝试，再拒绝，不发布多地址列表。
test('blocksSingleDestination', t => compare(t, [4], [4], []))

// 多地址直接报告被阻止项失败，仍可连接其余自有端点。
test('skipsBlockedAddress', t => compare(t, [6, 4], [6], [4]))

// 全部被阻止时按原顺序交付聚合错误，不建立连接。
test('aggregatesBlockedAddresses', t => compare(t, [6, 4], [6, 4], []))

// 解析回调前主动取消，保留原始原因，之后不应再尝试连接。
test('abortsBeforeLookupReturns', t => compare(t, [4], [], [], true))

// 构造阶段没有设置策略时，单独传入 connect 的参数不会重设套接字。
test('usesConstructorOptions', t => compare(t, [4], [4], [4], true, true))

// 工厂能在解析期中止 TLS，非零初始超时也只由工厂设置。解析器不返回候选，不会建立真实握手。
test('appliesFactoryTimeoutAndSignal', async t => {
  async function inspect(require, port) {
    const net = require('node:net')
    const tls = require('node:tls')
    const output = []
    for (const timeout of [0, 1500]) {
      const controller = new AbortController()
      const options = { host: 'localhost', port, timeout, signal: controller.signal, lookup() {} }
      const manual = new net.Socket().connect(options)
      const direct = net.createConnection(options)
      const secure = tls.connect(options)
      for (const socket of [manual, direct, secure]) {
        output.push([Object.hasOwn(socket, 'timeout'), socket.timeout])
      }
      manual.destroy()
      const reports = [direct, secure].map(socket => {
        const events = []
        socket.on('error', error => events.push([error.name, error.code, error.cause]))
        socket.on('close', failed => events.push(['close', failed]))
        return events
      })
      controller.abort('stopped')
      await new Promise(resolve => setImmediate(resolve))
      output.push(reports)
      direct.destroy()
      secure.destroy()
    }
    return JSON.stringify(output)
  }
  const endpoint = await connectionEndpoint(require, 4, 0, true)
  t.after(endpoint.close)
  const run = await sandbox()
  t.after(run.close)
  const expected = JSON.parse(await inspect(require, endpoint.port))
  const actual = JSON.parse(await run('return await (' + inspect + ')(require,' + endpoint.port + ')', true))
  assert.deepEqual(actual, expected)
})

// 解析完成前的写入由关闭事件结算，取消原因只传给套接字，写回调有独立的错误码。
test('settlesWriteBeforeConnection', async t => {
  async function write(require, port, abort) {
    const controller = new AbortController()
    const socket = new (require('node:net').Socket)({ signal: controller.signal })
    const trace = []
    let resume
    const closed = new Promise(resolve => socket.once('close', hadError => {
      trace.push(['close', hadError])
      resolve()
    }))
    socket.on('error', error => trace.push(['error', error.code, error.cause]))
    socket.connect({
      host: 'localhost', port, family: 4,
      lookup(host, options, done) { resume = done },
    })
    socket.write('hello', error => trace.push(['write', error?.code]))
    if (abort) controller.abort('cancel')
    else socket.destroy()
    resume(null, '127.0.0.1', 4)
    await closed
    await new Promise(resolve => setImmediate(resolve))
    return JSON.stringify(trace)
  }
  const endpoint = await connectionEndpoint(require, 4, 0, true)
  t.after(endpoint.close)
  const run = await sandbox()
  t.after(run.close)
  for (const abort of [false, true]) {
    const expected = JSON.parse(await write(require, endpoint.port, abort))
    const actual = JSON.parse(await run('return await (' + write + ')(require,' + endpoint.port + ',' + abort + ')', true))
    assert.deepEqual(expected.at(-1), ['write', 'ERR_SOCKET_CLOSED_BEFORE_CONNECTION'])
    assert.deepEqual(actual, expected)
  }
})

// 非法构造参数在两端都同步抛错，不触发解析或连接。
test('validatesSocketOptions', async t => {
  function validate(require) {
    const { Socket } = require('node:net')
    return JSON.stringify([{ signal: {} }, { blockList: {} }].map(options => {
      try {
        new Socket(options).destroy()
      } catch (error) {
        return [error.name, error.code, error.message]
      }
    }))
  }
  const run = await sandbox()
  t.after(run.close)
  assert.equal(await run('return (' + validate + ')(require)', true), validate(require))
})
