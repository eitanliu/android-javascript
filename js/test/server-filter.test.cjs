const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
const net = require('node:net')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')

// 只连接本例服务实际绑定的回环地址。被拒绝的连接可能收到 EOF 或连接复位。
function visit(address, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port })
    socket.on('error', error => {
      if (error.code !== 'ECONNRESET') reject(error)
    })
    socket.on('close', () => resolve(null))
    socket.resume()
  })
}

async function observe(require, visit, address, mode) {
  const net = require('node:net')
  const { once } = require('node:events')
  const list = new net.BlockList()
  const server = net.createServer({ blockList: list })
  const events = [server.blockList === list]
  server.on('connection', peer => {
    events.push(['connection', peer.remoteAddress, Object.hasOwn(peer, 'blockList')])
    peer.destroy()
  })
  server.on('drop', info => events.push(['drop', info.remoteAddress]))
  server.listen(0, address)
  await once(server, 'listening')
  try {
    if (mode !== 'missing') list.addAddress(address, 'ipv' + net.isIP(address))
    if (mode === 'capacity') server.maxConnections = 0
    await visit(address, server.address().port)
    events.push(await new Promise((resolve, reject) => {
      server.getConnections((error, count) => error ? reject(error) : resolve(count))
    }))
    list.clear()
    server.maxConnections = 1
    await visit(address, server.address().port)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
  return JSON.stringify(events)
}

// 宿主只授权一个端口 0 监听，入站信息来自实际接受的连接。独立的缺失地址分支模拟宿主没有返回地址。
async function isolated(t, address, mode) {
  const server = net.createServer()
  const shutdown = new AbortController()
  const peers = new Map()
  let next = 1
  t.after(() => {
    shutdown.abort()
    for (const socket of peers.values()) socket.destroy()
    if (server.listening) server.close()
  })
  async function socketTransport(operation, id, port, protocol) {
    if (operation === 'listen') {
      assert.deepEqual([id, port, protocol], [address, 0, 'TCP'])
      server.listen(0, address)
      await once(server, 'listening')
      return { id: 1, ...server.address() }
    }
    if (operation === 'accept') {
      assert.equal(id, 1)
      const [socket] = await once(server, 'connection', { signal: shutdown.signal })
      peers.set(++next, socket)
      return {
        id: next, address: mode === 'missing' && next === 2 ? undefined : socket.remoteAddress,
        port: socket.remotePort, family: socket.remoteFamily,
        localAddress: socket.localAddress, localPort: socket.localPort,
      }
    }
    assert.equal(operation, 'close')
    if (id === 1) {
      shutdown.abort()
      await new Promise(resolve => server.close(resolve))
    } else {
      peers.get(id).destroy()
      peers.delete(id)
    }
  }
  const run = await sandbox({}, {
    visit(host, port) {
      assert.equal(host, address)
      assert.equal(port, server.address().port)
      return visit(host, port)
    },
  }, { socketTransport })
  t.after(run.close)
  const value = await run('return await (' + observe + ')(require, host.visit, ' +
    JSON.stringify(address) + ', ' + JSON.stringify(mode) + ')', true)
  assert.equal(peers.size, 0)
  assert.equal(next, 3)
  return JSON.parse(value)
}

// 两族回环地址先阻止再放行，同一监听器保持工作，拒绝时没有 connection 或 drop。
test('filtersIncomingConnections', async t => {
  for (const address of ['127.0.0.1', '::1']) {
    const expected = JSON.parse(await observe(require, visit, address, 'blocked'))
    assert.deepEqual(expected, [true, 0, ['connection', address, false]])
    assert.deepEqual(await isolated(t, address, 'blocked'), expected)
  }
})

// 连接数限制先于地址规则，命中时保留 drop 和实际对端。
test('checksCapacityBeforeAddress', async t => {
  const address = '127.0.0.1'
  const expected = JSON.parse(await observe(require, visit, address, 'capacity'))
  assert.deepEqual(expected, [true, ['drop', address], 0, ['connection', address, false]])
  assert.deepEqual(await isolated(t, address, 'capacity'), expected)
})

// 即使过滤表为空，无法取得 IP 的网络连接也不能交给脚本。
test('closesPeerWithoutAddress', async t => {
  const address = '127.0.0.1'
  assert.deepEqual(await isolated(t, address, 'missing'), [true, 0, ['connection', address, false]])
})

// 管道没有网络地址，不做 IP 过滤。两端都只在本例私有目录中创建套接字。
test('leavesLocalPipesUnfiltered', async t => {
  async function local(require, path) {
    const net = require('node:net')
    const { once } = require('node:events')
    const blockList = new net.BlockList()
    blockList.addCIDR('0.0.0.0/0')
    blockList.addCIDR('::/0')
    let count = 0
    const server = net.createServer({ blockList }, socket => {
      count++
      socket.destroy()
    })
    server.listen(path)
    await once(server, 'listening')
    try {
      const client = net.connect(path)
      client.resume()
      await once(client, 'close')
      return count
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  }
  const directory = fs.mkdtempSync(join(tmpdir(), 'filter-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  assert.equal(await local(require, join(directory, 'a.sock')), 1)
  assert.equal(await run('return await (' + local + ')(require, "a.sock")', true), '1')
})

// 参数类型错误应在创建监听前同步报告。
test('validatesServerBlockList', async t => {
  function validate(require) {
    try {
      require('node:net').createServer({ blockList: {} })
    } catch (error) {
      return JSON.stringify([error.name, error.code, error.message])
    }
  }
  const run = await sandbox()
  t.after(run.close)
  assert.equal(await run('return (' + validate + ')(require)', true), validate(require))
})
