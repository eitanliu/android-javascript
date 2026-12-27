const assert = require('node:assert/strict')
const { once } = require('node:events')
const net = require('node:net')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')
const { connectionEndpoint } = require('../compat/connection-endpoint.mjs')

// 同一观察函数分别在原生与隔离环境运行。每次回调立即复制列表，避免后一次追加覆盖前一状态。
async function observe(require, port, candidates) {
  const socket = new (require('node:net').Socket)()
  const refused = -require('node:os').constants.errno.ECONNREFUSED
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
      error.address, error.port, error.errno === refused)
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

// 进度和最终错误都来自实际系统连接。桥只接受本例实际绑定的回环地址和端口。
function transport(port, candidates) {
  let client
  return async (action, name, requestedPort, protocol, family, timeout, ...args) => {
    if (action === 'close' && name === 1) {
      client.destroy()
      return
    }
    assert.deepEqual([action, name, requestedPort, protocol, family], ['connect', 'localhost', port, 'TCP', 0])
    assert.ok(timeout > 0)
    assert.deepEqual(args.at(-2), candidates.map(item => item.address))
    const progress = args.at(-1)
    const multiple = candidates.length > 1
    let failure
    for (const { address, family } of candidates) {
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
