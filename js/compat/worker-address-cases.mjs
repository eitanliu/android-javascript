// 只构造与传递地址对象，不解析域名、不建立网络连接。每次检查都等待真实消息或线程正常退出。
async function exchange(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const { BlockList, SocketAddress } = require('node:net')
  const { Worker } = require('node:worker_threads')
  const address = new SocketAddress({ family: 'ipv6', address: '2001:0db8::1', port: 443, flowlabel: 321 })
  const rules = new BlockList()
  rules.addAddress('192.0.2.1')
  const shared = structuredClone(rules)
  address.extra = 'private'
  rules.extra = 'private'
  const packet = { address, rules, shared, pairs: new Map([[address, rules]]) }
  packet.self = packet

  function handle() {
    const assert = require('node:assert/strict')
    const { parentPort, workerData: data } = require('node:worker_threads')
    const { SocketAddress, BlockList } = require('node:net')
    assert.equal(data.self, data)
    assert.equal(data.pairs.get(data.address), data.rules)
    assert.ok(SocketAddress.isSocketAddress(data.address))
    assert.ok(data.address instanceof SocketAddress)
    assert.equal(data.address.extra, undefined)
    assert.equal(data.rules.extra, undefined)
    assert.deepEqual(data.address.toJSON(), { address: '2001:db8::1', family: 'ipv6', port: 443, flowlabel: 321 })
    assert.ok(BlockList.isBlockList(data.rules))
    assert.notEqual(data.shared, data.rules)
    assert.equal(data.shared.check('192.0.2.1'), true)
    data.shared.addSubnet('2001:db8::', 64, 'ipv6')
    assert.equal(data.rules.check(data.address), true)
    data.rules.removeAddress('192.0.2.1')
    parentPort.once('message', payload => {
      assert.equal(payload.self, payload)
      assert.notEqual(payload.rules, data.rules)
      assert.deepEqual(data.rules.rules, ['Range: IPv4 203.0.113.1-203.0.113.9'])
      assert.equal(payload.rules.check('203.0.113.7'), true)
      payload.rules.clear()
      assert.equal(data.shared.size, 0)
      parentPort.postMessage('cleared')
    })
    parentPort.postMessage(data)
  }

  const worker = new Worker('(' + handle + ')()', { eval: true, workerData: packet })
  const exited = once(worker, 'exit')
  const messages = []
  worker.on('message', message => messages.push(message))
  const [copy] = await once(worker, 'message')
  assert.equal(copy.self, copy)
  assert.notEqual(copy.address, address)
  assert.equal(copy.pairs.get(copy.address), copy.rules)
  assert.equal(copy.address.address, address.address)
  assert.equal(copy.address.family, 'ipv6')
  assert.equal(copy.address.port, 443)
  assert.equal(copy.address.flowlabel, 321)
  assert.ok(copy.rules instanceof BlockList)
  assert.notEqual(copy.rules, rules)
  assert.equal(rules.check(address), true)
  assert.equal(rules.check('192.0.2.1'), false)
  copy.rules.removeSubnet('2001:db8::', 64, 'ipv6')
  rules.addRange('203.0.113.1', '203.0.113.9')
  assert.deepEqual(shared.rules, copy.rules.rules)
  worker.postMessage(packet)
  assert.deepEqual(await exited, [0])
  assert.deepEqual(messages, [copy, 'cleared'])
  assert.equal(rules.size, 0)
  assert.equal(copy.shared.size, 0)
  return 'ok'
}

async function nested(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const { Worker } = require('node:worker_threads')
  const { BlockList } = require('node:net')
  const first = new BlockList()
  const second = new BlockList()
  second.addAddress('192.0.2.3')

  function inner() {
    const { workerData } = require('node:worker_threads')
    workerData.first.addAddress('192.0.2.2')
    workerData.second.clear()
    workerData.third.addAddress('192.0.2.4')
  }
  function outer() {
    const assert = require('node:assert/strict')
    const { BlockList } = require('node:net')
    const { Worker, workerData, parentPort } = require('node:worker_threads')
    const { first, second, script } = workerData
    const third = new BlockList()
    const worker = new Worker(script, { eval: true, workerData: { first, second, third } })
    worker.on('message', () => assert.fail('Unexpected nested message'))
    worker.on('exit', status => {
      assert.equal(status, 0)
      assert.equal(first.check('192.0.2.2'), true)
      assert.equal(second.size, 0)
      assert.equal(third.check('192.0.2.4'), true)
      parentPort.postMessage(third)
      third.addAddress('192.0.2.5')
      first.clear()
      second.addAddress('192.0.2.6')
    })
  }

  const workerData = { first, second, script: '(' + inner + ')()' }
  const worker = new Worker('(' + outer + ')()', { eval: true, workerData })
  const received = []
  worker.on('message', message => received.push(message))
  assert.deepEqual(await once(worker, 'exit'), [0])
  assert.equal(received.length, 1)
  assert.equal(first.size, 0)
  assert.deepEqual(second.rules, ['Address: IPv4 192.0.2.6'])
  assert.deepEqual(received[0].rules, ['Address: IPv4 192.0.2.5', 'Address: IPv4 192.0.2.4'])
  return 'ok'
}

// 两条父子通道分别修改独立规则。父端收齐更新后只发普通消息，两端都应在下一次读取时看到合并结果。
async function siblings(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const { Worker } = require('node:worker_threads')
  const { BlockList } = require('node:net')
  const list = new BlockList()
  list.addAddress('192.0.2.10')
  function handle() {
    const { workerData, parentPort } = require('node:worker_threads')
    const { rules, address } = workerData
    parentPort.once('message', () => {
      parentPort.postMessage([rules.size, rules.check('192.0.2.11'), rules.check('192.0.2.12'), rules.check('192.0.2.10')])
    })
    rules.addAddress(address)
    parentPort.postMessage({ address, addressFlush: true })
  }
  const tasks = ['192.0.2.11', '192.0.2.12'].map(address => {
    const worker = new Worker('(' + handle + ')()', { eval: true, workerData: { rules: list, address } })
    return { worker, ready: once(worker, 'message'), exited: once(worker, 'exit') }
  })
  const reports = await Promise.all(tasks.map(task => task.ready))
  assert.deepEqual(reports, [[{ address: '192.0.2.11', addressFlush: true }], [{ address: '192.0.2.12', addressFlush: true }]])
  assert.equal(list.size, 3)
  list.removeAddress('192.0.2.10')
  await Promise.all(tasks.map(async ({ worker, exited }) => {
    const pending = once(worker, 'message')
    worker.postMessage('check')
    assert.deepEqual(await pending, [[2, true, true, false]])
    assert.deepEqual(await exited, [0])
  }))
  assert.equal(list.size, 2)
  return 'ok'
}

export function workerAddressCases() {
  function sample(name, operation, paths) {
    const id = 'integration/worker-address-' + name
    const verificationTypes = { 'node:worker_threads.Worker': 'constructor', 'node:net.BlockList': 'constructor' }
    for (const [type, names] of Object.entries(paths)) {
      for (const path of names) verificationTypes['node:net.' + path] = type
    }
    if (operation === exchange || operation === siblings) verificationTypes['node:worker_threads.Worker.prototype.postMessage'] = 'call'
    const apis = Object.keys(verificationTypes)
    return {
      id, filename: id + '.cjs', category: 'integration', modules: ['node:worker_threads', 'node:net'],
      apis, verifiedApis: apis, verificationTypes, source: 'return await (' + operation + ')(require)',
    }
  }
  return [
    sample('exchange', exchange, {
      constructor: ['SocketAddress'],
      getter: ['SocketAddress.prototype.address', 'SocketAddress.prototype.port', 'SocketAddress.prototype.family',
        'SocketAddress.prototype.flowlabel', 'BlockList.prototype.rules', 'BlockList.prototype.size'],
      call: ['SocketAddress.isSocketAddress', 'SocketAddress.prototype.toJSON', 'BlockList.isBlockList',
        'BlockList.prototype.check', 'BlockList.prototype.addAddress', 'BlockList.prototype.removeAddress',
        'BlockList.prototype.addSubnet', 'BlockList.prototype.removeSubnet', 'BlockList.prototype.addRange',
        'BlockList.prototype.clear'],
    }),
    sample('exit', nested, {
      getter: ['BlockList.prototype.rules', 'BlockList.prototype.size'],
      call: ['BlockList.prototype.addAddress', 'BlockList.prototype.check', 'BlockList.prototype.clear'],
    }),
    sample('siblings', siblings, {
      getter: ['BlockList.prototype.size'],
      call: ['BlockList.prototype.addAddress', 'BlockList.prototype.removeAddress', 'BlockList.prototype.check'],
    }),
  ]
}
