function review(name, module, check, types, ...args) {
  const id = 'behavior/review-' + name
  const verificationTypes = {}
  for (const [type, names] of Object.entries(types)) {
    for (const key of names) verificationTypes[module + '.' + key] = type
  }
  const apis = Object.keys(verificationTypes)
  return {
    id, filename: id + '.cjs', category: 'behavior', modules: [module],
    apis, verifiedApis: apis, verificationTypes,
    source: 'return await (' + check.toString() + ')(require, ...' + JSON.stringify(args) + ')',
  }
}

const members = (name, keys) => keys.map(key => name + (key.startsWith('[') ? '' : '.') + key)
const inspectKey = '[Symbol.for("nodejs.util.inspect.custom")]'

// 只解析数字地址。自动选择参数在当前用例内复原，不触发 DNS 或建立连接。
function addresses(require) {
  const assert = require('node:assert/strict')
  const net = require('node:net')
  const { SocketAddress } = net
  for (const [text, type] of [
    ['192.0.2.4', 4], ['::1', 6], ['::ffff:192.0.2.1', 6], ['fe80::1%eth-0', 6],
    ['::ffff:192.0.2.01', 0], ['192.0.2.01', 0], ['::1%zone_1', 0], ['localhost', 0],
  ]) {
    assert.equal(net.isIPv4(text), type === 4)
    assert.equal(net.isIPv6(text), type === 6)
    assert.equal(net.isIP(text), type)
  }
  const original = net.getDefaultAutoSelectFamily()
  const timeout = net.getDefaultAutoSelectFamilyAttemptTimeout()
  try {
    net.setDefaultAutoSelectFamily(!original)
    assert.equal(net.getDefaultAutoSelectFamily(), !original)
    net.setDefaultAutoSelectFamilyAttemptTimeout(1)
    assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 10)
    for (const value of [0, -1, 1.5, 0x80000000]) {
      assert.throws(() => net.setDefaultAutoSelectFamilyAttemptTimeout(value), { code: 'ERR_OUT_OF_RANGE' })
    }
    assert.throws(() => net.setDefaultAutoSelectFamily(0), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.throws(() => net.setDefaultAutoSelectFamilyAttemptTimeout('50'), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 10)
  } finally {
    net.setDefaultAutoSelectFamily(original)
    net.setDefaultAutoSelectFamilyAttemptTimeout(timeout)
  }
  const value = new SocketAddress({ address: '2001:0db8::1', family: 'IPv6', port: '443', flowlabel: 123 })
  assert.equal(value.address, '2001:db8::1')
  assert.equal(value.port, 443)
  assert.equal(value.family, 'ipv6')
  assert.equal(value.flowlabel, 123)
  assert.deepEqual(value.toJSON(), { address: '2001:db8::1', port: 443, family: 'ipv6', flowlabel: 123 })
  assert.equal(SocketAddress.isSocketAddress(value), true)
  assert.equal(SocketAddress.isSocketAddress(Object.create(SocketAddress.prototype)), false)
  assert.equal(SocketAddress.parse('[::1]:8080').port, 8080)
  assert.equal(SocketAddress.parse('localhost'), undefined)
  assert.throws(() => SocketAddress.parse(null), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => new SocketAddress({ port: -1 }), { code: 'ERR_SOCKET_BAD_PORT' })
  assert.throws(() => new SocketAddress({ family: 'bad' }), { code: 'ERR_INVALID_ARG_VALUE' })
  const custom = Symbol.for('nodejs.util.inspect.custom')
  assert.equal(value[custom](2, { breakLength: 300 }), "SocketAddress { address: '2001:db8::1', port: 443, family: 'ipv6', flowlabel: 123 }")
  return 'ok'
}

function blockList(require) {
  const assert = require('node:assert/strict')
  const { BlockList, SocketAddress } = require('node:net')
  const list = new BlockList()
  assert.equal(BlockList.isBlockList(list), true)
  assert.equal(BlockList.isBlockList(Object.create(BlockList.prototype)), false)
  const item = new SocketAddress({ address: '192.0.2.1' })
  list.addAddress(item)
  list.addAddresses(['192.0.2.2', '192.0.2.3'])
  list.addRange('198.51.100.2', '198.51.100.5')
  list.addSubnet('2001:db8::', 32, 'ipv6')
  list.addCIDR('203.0.113.0/24')
  assert.equal(list.size, 6)
  assert.equal(list.check(item), true)
  assert.equal(list.check('::ffff:192.0.2.1', 'ipv6'), true)
  assert.equal(list.check('198.51.100.5'), true)
  assert.equal(list.check('198.51.100.6'), false)
  assert.equal(list.check('2001:db8:1::1', 'ipv6'), true)
  assert.equal(list.check('203.0.113.10'), true)
  const rules = list.toJSON()
  assert.deepEqual(list.rules, rules)
  assert.ok(rules.includes('Subnet: IPv6 2001:db8::/32'))
  list.removeAddress(item)
  list.removeRange('198.51.100.2', '198.51.100.5')
  list.removeSubnet('2001:db8::', 32, 'ipv6')
  list.removeCIDR('203.0.113.0/24')
  assert.equal(list.size, 2)
  assert.equal(list.check(item), false)
  list.clear()
  assert.equal(list[Symbol.for('nodejs.util.inspect.custom')](2, {}), 'BlockList { rules: [] }')
  list.fromJSON(JSON.stringify(rules))
  assert.deepEqual(list.rules.sort(), rules.sort())
  list.clear()
  assert.throws(() => list.addAddresses([item, 1]), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => list.addAddresses([], 1), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => list.addCIDRs(['192.0.2.0/24', 'invalid']), { code: 'ERR_INVALID_ARG_VALUE' })
  assert.throws(() => list.addSubnet('192.0.2.0', 33), { code: 'ERR_OUT_OF_RANGE' })
  assert.equal(list.size, 0)
  assert.equal(Object.isFrozen(BlockList.PRIVATE_RANGES), true)
  list.addCIDRs(BlockList.PRIVATE_RANGES)
  assert.equal(list.check('127.0.0.1'), true)
  assert.equal(list.check('::1', 'ipv6'), true)
  assert.equal(list.check('192.0.2.1'), false)
  return 'ok'
}

// 每个构造器独立实例化。自定义事件不模拟 connect、secureConnect 或其他网络状态。
async function events(require, module, name) {
  const assert = require('node:assert/strict')
  const core = require('node:events')
  const Type = require(module)[name]
  const instance = new Type()
  try {
    assert.ok(instance instanceof Type.EventEmitter)
    for (const key of ['usingDomains', 'captureRejections', 'captureRejectionSymbol', 'errorMonitor',
      'kMaxEventTargetListeners', 'kMaxEventTargetListenersWarned', 'defaultMaxListeners']) {
      assert.equal(Type[key], core[key])
    }
    Type.init.call(instance)
    assert.equal(instance.getMaxListeners(), Type.defaultMaxListeners)
    instance.setMaxListeners(12)
    assert.equal(Type.getMaxListeners(instance), 12)
    Type.setMaxListeners(14, instance)
    assert.equal(instance.getMaxListeners(), 14)
    const resource = new Type.EventEmitterAsyncResource({ name: 'SocketObservation' })
    const log = []
    resource.on('record', message => log.push(message))
    const listener = label => value => resource.emit('record', label + value)
    const first = listener('first')
    const second = listener('second')
    const normal = listener('normal')
    const last = listener('last')
    const extra = listener('extra')
    const event = Symbol('observation')
    assert.equal(instance.addListener(event, normal), instance)
    assert.equal(instance.on(event, extra), instance)
    assert.equal(instance.prependListener(event, second), instance)
    assert.equal(instance.once(event, last), instance)
    assert.equal(instance.prependOnceListener(event, first), instance)
    assert.equal(instance.listenerCount(event), 5)
    assert.equal(Type.listenerCount(instance, event), 5)
    assert.ok(instance.eventNames().includes(event))
    assert.deepEqual(instance.listeners(event), [first, second, normal, extra, last])
    assert.deepEqual(Type.getEventListeners(instance, event), instance.listeners(event))
    assert.equal(instance.rawListeners(event)[0].listener, first)
    const once = Type.once(instance, event)
    const stream = Type.on(instance, event)
    try {
      assert.equal(instance.emit(event, 1), true)
      assert.deepEqual(await once, [1])
      assert.deepEqual((await stream.next()).value, [1])
      assert.deepEqual(log, ['first1', 'second1', 'normal1', 'extra1', 'last1'])
      assert.equal(instance.off(event, normal), instance)
      assert.equal(instance.removeListener(event, extra), instance)
      instance.emit(event, 2)
      assert.equal(log.at(-1), 'second2')
    } finally {
      await stream.return()
      resource.emitDestroy()
    }
    assert.equal(instance.removeAllListeners(event), instance)
    assert.equal(instance.emit(event), false)
    const controller = new AbortController()
    let aborted = 0
    const registration = Type.addAbortListener(controller.signal, () => aborted++)
    controller.abort()
    registration[Symbol.dispose]()
    assert.equal(aborted, 1)
    assert.throws(() => instance.on(event, null), { code: 'ERR_INVALID_ARG_TYPE' })
    return 'ok'
  } finally {
    if (name !== 'Server') instance.destroy()
  }
}

const sockets = [['node:net', 'Socket'], ['node:net', 'Stream'], ['node:tls', 'TLSSocket']]
const servers = [['node:net', 'Server'], ['node:tls', 'Server']]
const label = (module, name) => module.slice(5) + '-' + name.toLowerCase()

function eventCases() {
  return [...sockets, ...servers].map(([module, name]) => {
    const prototype = name + '.prototype'
    return review(label(module, name) + '-events', module, events, {
      constructor: [name, name + '.EventEmitterAsyncResource'],
      value: members(name, ['EventEmitter', 'usingDomains', 'captureRejectionSymbol', 'captureRejections', 'errorMonitor',
        'defaultMaxListeners', 'kMaxEventTargetListeners', 'kMaxEventTargetListenersWarned']),
      call: [
        ...members(name, ['getEventListeners', 'getMaxListeners', 'listenerCount', 'setMaxListeners', 'init']),
        ...members(prototype, ['getMaxListeners', 'setMaxListeners', 'removeListener', 'off', 'removeAllListeners',
          'listeners', 'rawListeners', 'listenerCount', 'eventNames']),
      ],
      event: [
        ...members(name, ['on', 'once', 'addAbortListener']),
        ...members(prototype, ['emit', 'addListener', 'on', 'prependListener', 'once', 'prependOnceListener']),
      ],
    }, module, name)
  })
}

export function networkReviewCases() {
  return [
    ...eventCases(),
    review('net-addresses', 'node:net', addresses, {
      constructor: ['SocketAddress'],
      getter: members('SocketAddress.prototype', ['address', 'port', 'family', 'flowlabel']),
      call: ['isIP', 'isIPv4', 'isIPv6', 'getDefaultAutoSelectFamily', 'setDefaultAutoSelectFamily',
        'getDefaultAutoSelectFamilyAttemptTimeout', 'setDefaultAutoSelectFamilyAttemptTimeout',
        'SocketAddress.parse', 'SocketAddress.isSocketAddress', ...members('SocketAddress.prototype', ['toJSON', inspectKey])],
    }),
    review('net-block-list', 'node:net', blockList, {
      constructor: ['BlockList'], value: ['BlockList.PRIVATE_RANGES'],
      getter: ['BlockList.prototype.size', 'BlockList.prototype.rules'],
      call: ['BlockList.isBlockList', ...members('BlockList.prototype', [
        'addAddress', 'addAddresses', 'addRange', 'addSubnet', 'addCIDR', 'addCIDRs',
        'removeAddress', 'removeRange', 'removeSubnet', 'removeCIDR', 'check', 'clear', 'toJSON', 'fromJSON', inspectKey,
      ])],
    }),
  ]
}
