const assert = require('node:assert/strict')
const { once } = require('node:events')
const net = require('node:net')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')
const { connectionEndpoint } = require('../compat/connection-endpoint.mjs')

// 同一观察函数分别在原生与隔离环境运行。每次回调立即复制列表，避免后一次追加覆盖前一状态。
async function observe(require, port, candidates) {
  const socket = new (require('node:net').Socket)()
  const errno = require('node:os').constants.errno
  const trace = []
  const failures = []
  function record(name, ...args) {
    const attempts = socket.autoSelectFamilyAttemptedAddresses
    trace.push([name, socket.connecting, socket.destroyed, Object.hasOwn(socket, 'autoSelectFamilyAttemptedAddresses'),
      attempts?.slice(), ...args])
  }
  socket.on('lookup', (...args) => record('lookup', ...args))
  socket.on('connectionAttempt', (...args) => record('attempt', ...args))
  socket.on('connectionAttemptTimeout', (...args) => record('timeout', ...args))
  socket.on('connectionAttemptFailed', (address, port, family, error) => {
    failures.push(error)
    record('failed', address, port, family, error.name, error.code, error.message, error.syscall,
      error.address, error.port, error.errno === -errno[error.code])
  })
  socket.on('error', error => {
    const errors = error.errors ?? [error]
    record('error', error.name, error.code, error.message, errors.map(item => failures.indexOf(item)))
  })
  socket.on('connect', () => {
    record('connect', socket.remoteAddress, socket.remotePort, socket.remoteFamily)
    socket.destroy()
  })
  socket.on('ready', () => record('ready'))
  const done = new Promise(resolve => socket.on('close', hadError => {
    record('close', hadError)
    resolve()
  }))
  socket.connect({
    host: 'localhost', port, autoSelectFamily: true,
    lookup(host, settings, callback) {
      if (host !== 'localhost' || !settings.all) throw Error('Unexpected lookup')
      process.nextTick(callback, null, candidates)
    },
  })
  record('returned')
  await done
  return JSON.stringify(trace)
}

// 仅声明族与实际地址一致的项交由系统连接。桥只接受本例实际绑定的回环地址和端口。
function transport(port, candidates, order = candidates) {
  let client
  return async (action, name, requestedPort, protocol, family, timeout, ...args) => {
    if (action === 'close' && name === 1) {
      client.destroy()
      return
    }
    assert.deepEqual([action, name, requestedPort, protocol, family], ['connect', 'localhost', port, 'TCP', 0])
    assert.ok(timeout > 0)
    assert.deepEqual(args[2], candidates.map(item => item.address))
    const mixed = candidates.some(item => net.isIP(item.address) !== item.family)
    assert.equal(args.length, mixed ? 5 : 4)
    if (mixed) assert.deepEqual(args[3], candidates.map(item => item.family))
    const progress = args.at(-1)
    const multiple = order.length > 1
    let failure
    for (const { address, family } of order) {
      if (net.isIP(address) !== family) {
        const proceed = await progress({ address, family, multiple, confirm: true })
        if (proceed) {
          progress({ address, family, multiple, code: 'EINVAL' })
          failure = Object.assign(Error('Invalid address family'), { code: 'EINVAL' })
        }
        continue
      }
      client = new net.Socket()
      client.on('connectionAttempt', () => progress({ address, family, multiple }))
      client.on('connectionAttemptFailed', (ip, targetPort, version, error) => {
        progress({ address: ip, family: version, multiple, code: error.code })
      })
      client.connect({ host: address, port, family })
      try {
        await once(client, 'connect')
        return {
          id: 1, address: client.remoteAddress, port: client.remotePort, family: client.remoteFamily,
          localAddress: client.localAddress, localPort: client.localPort,
        }
      } catch (error) {
        client.destroy()
        assert.equal(error.code, 'ECONNREFUSED')
        failure = error
      }
    }
    throw failure
  }
}

async function compare(t, versions, accepting) {
  const candidates = []
  let port = 0
  for (const family of versions) {
    const endpoint = await connectionEndpoint(require, family, port, family === accepting)
    t.after(endpoint.close)
    port = endpoint.port
    candidates.push({ address: endpoint.address, family })
  }
  const run = await sandbox({}, {}, { socketTransport: transport(port, candidates) })
  t.after(run.close)
  const expected = JSON.parse(await observe(require, port, candidates))
  const actual = JSON.parse(await run('return await (' + observe + ')(require, ' + port + ', ' +
    JSON.stringify(candidates) + ')', true))
  assert.equal(expected.some(([name]) => name === 'connect'), !!accepting)
  const failed = expected.filter(([name]) => name === 'failed')
  assert.equal(failed.length, accepting ? versions.indexOf(accepting) : versions.length)
  assert.deepEqual(actual, expected)
}

// 单地址无尝试列表，连接成功后在 connect 回调内立即销毁。
test('singleAddressConnects', t => compare(t, [4], 4))

async function lookupTypes(require, port) {
  const net = require('node:net')
  const rows = []
  for (const id of ['object', 'getter', 'symbol', 'number', 'plain', 'family']) {
    let calls = 0
    const values = {
      object: { toString() { calls++; return '127.0.0.1' } },
      getter: { get [Symbol.toPrimitive]() { calls++; return () => '127.0.0.1' } },
      symbol: Symbol('address'), number: 123, plain: {}, family: '127.0.0.1',
    }
    const address = values[id]
    const socket = new net.Socket()
    const trace = []
    const closed = new Promise(resolve => socket.once('close', resolve))
    socket.on('lookup', (_, received) => trace.push(['lookup', received === address]))
    socket.on('connectionAttempt', () => trace.push('attempt'))
    socket.on('error', error => trace.push([error.name, error.code, error.message]))
    try {
      socket.connect({
        host: 'localhost', port, autoSelectFamily: false,
        lookup(name, options, done) { done(null, address, id === 'family' ? 7 : 4) },
      })
      trace.push('returned')
      await closed
      rows.push([id, calls, trace])
    } finally {
      socket.destroy()
    }
  }
  return JSON.stringify(rows)
}

// 只使用本例持有的回环端口。对象即使能转成 IP 也必须在向宿主提交连接前失败。
test('lookupRequiresNumericAddressStrings', async t => {
  const endpoint = await connectionEndpoint(require, 4, 0, true)
  t.after(endpoint.close)
  const attempts = []
  const run = await sandbox({}, {}, { socketTransport(method) {
    attempts.push(method)
    throw Error('Unexpected socket request')
  } })
  t.after(run.close)
  const expected = JSON.parse(await lookupTypes(require, endpoint.port))
  for (const [id, , trace] of expected) {
    assert.deepEqual(trace.slice(0, 2), [['lookup', true], 'returned'])
    assert.equal(trace[2][1], id === 'family' ? 'ERR_INVALID_ADDRESS_FAMILY' : 'ERR_INVALID_IP_ADDRESS')
  }
  const actual = JSON.parse(await run('return await (' + lookupTypes + ')(require, ' + endpoint.port + ')', true))
  assert.deepEqual(attempts, [])
  assert.deepEqual(actual, expected)
})

// 无效地址族与合法地址族下的错误地址分开处理。两个回环端口均由本例持有，不触发系统解析。
test('declaredFamilyMustMatchLookupAddress', async t => {
  const first = await connectionEndpoint(require, 4, 0, true)
  t.after(first.close)
  const second = await connectionEndpoint(require, 6, first.port, true)
  t.after(second.close)
  const calls = []
  const run = await sandbox({}, {}, { socketTransport(method) {
    calls.push(method)
    throw Error('Unexpected socket request')
  } })
  t.after(run.close)
  async function probe(require, port) {
    const rows = []
    const v4 = { address: '127.0.0.1', family: 6 }
    const v6 = { address: '::1', family: 4 }
    for (const entry of [v4, v6, [v4], [v4, v6]]) {
      const socket = new (require('node:net').Socket)()
      const trace = []
      const closed = new Promise(resolve => socket.once('close', resolve))
      socket.on('lookup', (error, address, family) => trace.push(['lookup', address, family]))
      socket.on('connectionAttempt', (...args) => trace.push(['attempt', ...args]))
      socket.on('connectionAttemptFailed', (address, port, family, error) => trace.push(['failed', address, port, family, error.code]))
      socket.on('error', error => trace.push(['error', error.name, error.code, error.syscall, error.address, error.port]))
      try {
        socket.connect({
          host: 'localhost', port, autoSelectFamily: Array.isArray(entry),
          lookup(name, options, done) {
            if (options.all) done(null, entry)
            else done(null, entry.address, entry.family)
          },
        })
        trace.push('returned')
        await closed
        rows.push([trace, socket.autoSelectFamilyAttemptedAddresses])
      } finally {
        socket.destroy()
      }
    }
    return JSON.stringify(rows)
  }
  const expected = JSON.parse(await probe(require, first.port))
  for (const [trace] of expected) assert.equal(trace.at(-1)[2], 'EINVAL')
  const actual = JSON.parse(await run('return await (' + probe + ')(require, ' + first.port + ')', true))
  assert.deepEqual(calls, [])
  assert.deepEqual(actual, expected)
})

// 单地址错误直接交付，不包装为聚合错误。
test('singleAddressRefuses', t => compare(t, [6], null))

// 多地址首选端点已接受时，列表中只有真实尝试的一项。
test('firstAddressConnects', t => compare(t, [4, 6], 4))

// 两种地址族均实际验证先拒绝再成功，顺序由受控解析结果决定。
test('secondAddressConnects', async t => {
  await compare(t, [6, 4], 4)
  await compare(t, [4, 6], 6)
})

// 聚合错误按首次尝试的顺序保留同一批错误对象。
test('allAddressesRefuse', t => compare(t, [6, 4], null))

// 混合声明保留回调原始数组。按声明族分组后，同一个数字地址仍可用正确的族重试。
test('mixedLookupFamiliesKeepOrderAndErrors', async t => {
  const first = await connectionEndpoint(require, 4, 0, true)
  t.after(first.close)
  const second = await connectionEndpoint(require, 6, first.port, false)
  t.after(second.close)
  const port = first.port
  const v4 = { address: first.address, family: 4 }
  const v6 = { address: second.address, family: 6 }
  const wrong4 = { address: first.address, family: 6 }
  const wrong6 = { address: second.address, family: 4 }
  for (const [records, order, failures, connected] of [
    [[wrong6, v4], [wrong6, v4], ['EINVAL'], true],
    [[v4, wrong6], [v4, wrong6], [], true],
    [[wrong4, v6], [wrong4, v6], ['EINVAL', 'ECONNREFUSED'], false],
    [[v6, wrong4], [v6, wrong4], ['ECONNREFUSED', 'EINVAL'], false],
    [[wrong4, v6, wrong4, v4], [wrong4, v4, v6], ['EINVAL'], true],
  ]) {
    const expected = JSON.parse(await observe(require, port, records))
    assert.deepEqual(expected.filter(row => row[0] === 'failed').map(row => row[9]), failures)
    assert.equal(expected.some(row => row[0] === 'connect'), connected)
    const run = await sandbox({}, {}, { socketTransport: transport(port, records, order) })
    try {
      const source = 'return await (' + observe + ')(require, ' + port + ', ' + JSON.stringify(records) + ')'
      assert.deepEqual(JSON.parse(await run(source, true)), expected)
    } finally {
      run.close()
    }
  }
})
