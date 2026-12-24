const assert = require('node:assert/strict')
const dgram = require('node:dgram')
const { once } = require('node:events')
const address = '127.0.0.1'
const bound = dgram.createSocket('udp4')
const connected = dgram.createSocket('udp4')
const ipv6 = dgram.createSocket('udp6')
try {
  const order = []
  const ready = once(bound, 'listening')
  bound.on('listening', () => order.push('listening'))
  const local = bound.bindSync({ address, port: 0 })
  order.push('returned')
  assert.equal(local.address, address)
  assert.equal(local.family, 'IPv4')
  assert.ok(local.port > 0)
  assert.deepStrictEqual(bound.address(), local)
  await ready
  assert.deepStrictEqual(order, ['returned', 'listening'])
  const errors = []
  bound.on('error', error => errors.push(error.message))
  assert.equal(bound.setTTL(22), 22)
  assert.equal(bound.setMulticastTTL(2), 2)
  assert.equal(bound.setMulticastLoopback(true), true)
  assert.equal(bound.setMulticastInterface(address), undefined)
  const group = '239.255.42.17'
  assert.equal(bound.addMembership(group, address), undefined)
  assert.equal(bound.dropMembership(group, address), undefined)
  assert.equal(bound.addSourceSpecificMembership(address, group, address), undefined)
  assert.equal(bound.dropSourceSpecificMembership(address, group, address), undefined)
  const zone = process.platform === 'darwin' ? '::%lo0' : '::%lo'
  const local6 = ipv6.bindSync({ address: '::1' })
  assert.equal(local6.family, 'IPv6')
  assert.equal(local6.address, '::1')
  ipv6.on('error', error => errors.push(error.message))
  assert.equal(ipv6.setMulticastInterface(zone), undefined)
  assert.equal(ipv6.addMembership('ff02::123', zone), undefined)
  assert.equal(ipv6.dropMembership('ff02::123', zone), undefined)
  assert.equal(ipv6.addSourceSpecificMembership('::1', 'ff02::123', zone), undefined)
  assert.equal(ipv6.dropSourceSpecificMembership('::1', 'ff02::123', zone), undefined)
  assert.throws(() => bound.remoteAddress(), { code: 'ERR_SOCKET_DGRAM_NOT_CONNECTED' })
  assert.throws(() => bound.disconnect(), { code: 'ERR_SOCKET_DGRAM_NOT_CONNECTED' })
  for (const sync of [true, false]) {
    const pending = once(bound, 'connect')
    if (sync) assert.equal(bound.connectSync(7, address), undefined)
    else assert.equal(bound.connect(7, address), undefined)
    await pending
    assert.equal(bound.remoteAddress().port, 7)
    assert.equal(bound.address().port, local.port)
    assert.throws(() => bound.connect(7, address), { code: 'ERR_SOCKET_DGRAM_IS_CONNECTED' })
    assert.equal(bound.disconnect(), undefined)
    assert.throws(() => bound.remoteAddress(), { code: 'ERR_SOCKET_DGRAM_NOT_CONNECTED' })
    assert.equal(bound.address().port, local.port)
  }
  assert.deepStrictEqual(order, ['returned', 'listening'])
  assert.throws(() => bound.setTTL(-1), { code: 'EINVAL' })
  const active = () => process.getActiveResourcesInfo().filter(value => value === 'UDPWrap').length
  const before = active()
  bound.unref()
  assert.equal(active(), before - 1)
  bound.ref()
  assert.equal(active(), before)
  const event = once(connected, 'connect')
  connected.on('listening', () => order.push('local'))
  connected.on('connect', () => order.push('peer'))
  assert.equal(connected.connectSync(7, address), undefined)
  order.push('connected')
  assert.equal(connected.remoteAddress().port, 7)
  await event
  assert.deepStrictEqual(order.slice(-3), ['connected', 'local', 'peer'])
  await require('timers/promises').setTimeout(40)
  assert.deepStrictEqual(errors, [])
} finally {
  bound.close()
  connected.close()
  ipv6.close()
}
'ok'
