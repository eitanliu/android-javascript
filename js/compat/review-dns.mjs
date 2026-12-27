import packet from 'dns-packet'
import { streamAliasCases } from './review-streams.mjs'

const routes = ['node:dns', 'node:dns.promises', 'node:dns/promises']
const codes = {
  NODATA: 'ENODATA', FORMERR: 'EFORMERR', SERVFAIL: 'ESERVFAIL', NOTFOUND: 'ENOTFOUND',
  NOTIMP: 'ENOTIMP', REFUSED: 'EREFUSED', BADQUERY: 'EBADQUERY', BADNAME: 'EBADNAME',
  BADFAMILY: 'EBADFAMILY', BADRESP: 'EBADRESP', CONNREFUSED: 'ECONNREFUSED', TIMEOUT: 'ETIMEOUT',
  EOF: 'EOF', FILE: 'EFILE', NOMEM: 'ENOMEM', DESTRUCTION: 'EDESTRUCTION', BADSTR: 'EBADSTR',
  BADFLAGS: 'EBADFLAGS', NONAME: 'ENONAME', BADHINTS: 'EBADHINTS', NOTINITIALIZED: 'ENOTINITIALIZED',
  LOADIPHLPAPI: 'ELOADIPHLPAPI', ADDRGETNETWORKPARAMS: 'EADDRGETNETWORKPARAMS', CANCELLED: 'ECANCELLED',
}

function sample(name, source, entries, mode = 'default', fixtures = []) {
  const id = 'integration/' + name
  const verificationTypes = Object.fromEntries(entries)
  const apis = Object.keys(verificationTypes)
  const modules = [...new Set(apis.map(api => api.split('.')[0]))]
  return { id, category: 'integration', filename: id + '.cjs', source, mode, modules, fixtures,
    apis, verifiedApis: apis, verificationTypes }
}

function paths(owners, names, kind = 'call') {
  return owners.flatMap(owner => names.map(name => [owner + '.' + name, kind]))
}

// 数值地址直接返回，不调用系统解析器。
async function literals(require, codes) {
  const assert = require('node:assert/strict')
  const dns = require('node:dns')
  for (const api of [dns, dns.promises, require('node:dns/promises')]) {
    for (const [key, value] of Object.entries(codes)) assert.equal(api[key], value)
    const prior = api.getDefaultResultOrder()
    try {
      api.setDefaultResultOrder('ipv6first')
      assert.equal(api.getDefaultResultOrder(), 'ipv6first')
    } finally {
      api.setDefaultResultOrder(prior)
    }
    const hints = dns.ADDRCONFIG | dns.ALL | dns.V4MAPPED
    assert.equal(new Set([dns.ADDRCONFIG, dns.ALL, dns.V4MAPPED]).size, 3)
    const options = { all: true, hints }
    const result = api === dns
      ? await new Promise((resolve, reject) => api.lookup('127.0.0.1', options, (e, v) => e ? reject(e) : resolve(v)))
      : await api.lookup('127.0.0.1', options)
    assert.deepEqual(result, [{ address: '127.0.0.1', family: 4 }])
  }
  return 'ok'
}

// lookupService 使用系统反查而非 Resolver.setServers。在调用前确认标准回环映射，不向脚本传入 hosts 内容。
async function localService(require) {
  const mapped = typeof serviceFixtureMapped === 'boolean' ? serviceFixtureMapped :
    require('node:fs').readFileSync('/etc/hosts', 'utf8').split('\n').some(line =>
      /^\s*127\.0\.0\.1\s+localhost(?:\s|$)/.test(line))
  if (!mapped) throw Object.assign(Error('Localhost entry unavailable'), { code: 'ERR_TEST_SKIP' })
  const assert = require('node:assert/strict')
  const dns = require('node:dns')
  const results = []
  for (const api of [dns, dns.promises, require('node:dns/promises')]) {
    for (const [port, name] of [[80, 'http'], ['021', 'ftp'], [110, 'pop3'], [993, 'imaps'], [65535, '65535']]) {
      const result = api === dns ? await new Promise((resolve, reject) => {
        let returned = false
        api.lookupService('127.0.0.1', port, (error, hostname, service) => {
          if (!returned) reject(Error('Early lookupService callback'))
          else if (error) reject(error)
          else resolve({ hostname, service })
        })
        returned = true
      }) : await api.lookupService('127.0.0.1', port)
      assert.ok(result.hostname === 'localhost', 'Unexpected loopback hostname')
      assert.equal(result.service, name)
      if (port === 80) results.push([result.hostname, result.service])
    }
  }
  return results
}

// 只走参数拒绝，不查询宿主服务表，不加入任何组。
async function invalidInputs() {
  const assert = require('node:assert/strict')
  const dns = require('node:dns')
  for (const api of [dns, dns.promises, require('node:dns/promises')]) {
    const args = api === dns ? ['not-an-address', 80, () => {}] : ['not-an-address', 80]
    assert.throws(() => api.lookupService(...args), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  const dgram = require('node:dgram')
  const socket = dgram.createSocket('udp4')
  const missing = { code: 'ERR_MISSING_ARGS', message: 'The "multicastAddress" argument must be specified' }
  const wrong = { code: 'ERR_INVALID_ARG_TYPE', message: /"sourceAddress"/ }
  try {
    assert.throws(() => socket.addMembership(), missing)
    assert.throws(() => socket.dropMembership(), missing)
    assert.throws(() => socket.addSourceSpecificMembership(), wrong)
    assert.throws(() => socket.dropSourceSpecificMembership(), wrong)
  } finally {
    await socket[Symbol.asyncDispose]()
  }
  assert.throws(() => socket.addMembership(), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
  return 'ok'
}

const records = {
  A: '127.0.0.42', AAAA: '::1', NS: 'ns.review.test', CNAME: 'alias.review.test', PTR: 'host.review.test',
  MX: { preference: 7, exchange: 'mail.review.test' },
  SRV: { priority: 1, weight: 2, port: 1234, target: 'api.review.test' },
  TXT: [Buffer.from('alpha'), Buffer.from('beta')],
  SOA: { mname: 'ns.review.test', rname: 'admin.review.test', serial: 1, refresh: 2, retry: 3, expire: 4, minimum: 5 },
  NAPTR: { order: 9, preference: 6, flags: 's', services: 'test', regexp: '', replacement: 'service.review.test' },
  CAA: { flags: 0, tag: 'issue', value: 'ca.review.test' },
  TLSA: { usage: 3, selector: 1, matchingType: 0, certificate: Buffer.of(0, 128, 255) },
}

// 两端夹具只按问题名称和记录类型匹配预生成的响应，每次仅替换报文 ID。
function answers() {
  function entry(name, type, kinds) {
    const response = packet.encode({
      type: 'response', flags: packet.RECURSION_DESIRED | packet.RECURSION_AVAILABLE,
      questions: [{ name, type }],
      answers: kinds.map(type => ({ name, type, ttl: 30, data: records[type] })),
    })
    const question = response.subarray(12, 12 + packet.question.encodingLength({ name, type }))
    return { path: 'answers/' + question.toString('hex') + '.bin', base64: response.toString('base64') }
  }
  return [
    ...Object.keys(records).map(type => entry('review.test', type, [type])),
    entry('review.test', 'ANY', ['A', 'AAAA', 'MX', 'TXT']),
    entry('42.0.0.127.in-addr.arpa', 'PTR', ['PTR']),
    entry('cancel.test', 'A', []),
  ]
}

// 两个协议共享端口号。配对冲突时 finally 先释放两端，执行查询后发生的任何错误均原样返回。
export async function withDnsPair(require, execute) {
  const { once } = require('node:events')
  while (true) {
    const server = require('node:net').createServer()
    const socket = require('node:dgram').createSocket('udp4')
    try {
      try {
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        socket.bind(server.address().port, '127.0.0.1')
        await once(socket, 'listening')
      } catch (error) {
        if (error.code === 'EADDRINUSE') continue
        throw error
      }
      return await execute(server, socket)
    } finally {
      await Promise.all([new Promise(resolve => socket.close(resolve)), new Promise(resolve => server.close(resolve))])
    }
  }
}

async function reference(require, execute, server, socket) {
  const { readFileSync } = require('node:fs')
  const failure = Promise.withResolvers()
  let retry
  const read = question => {
    const end = question.indexOf(0, 12) + 5
    const key = question.subarray(12, end).toString('hex')
    const answer = readFileSync('answers/' + key + '.bin')
    question.copy(answer, 0, 0, 2)
    return { answer, end, mx: question.readUInt16BE(end - 4) === 15 }
  }
  server.on('connection', peer => {
    retry = peer
    let pending = Buffer.alloc(0)
    peer.on('error', failure.reject)
    peer.on('data', data => {
      pending = Buffer.concat([pending, data])
      if (pending.length < 2 || pending.length < 2 + pending.readUInt16BE(0)) return
      try {
        const { answer, mx } = read(pending.subarray(2))
        if (!mx || peer.remoteAddress !== '127.0.0.1') throw Error('Unexpected TCP query')
        const size = Buffer.alloc(2)
        size.writeUInt16BE(answer.length)
        peer.end(Buffer.concat([size, answer]))
      } catch (error) {
        failure.reject(error)
      }
    })
  })
  socket.on('message', (question, peer) => {
    try {
      if (peer.address !== '127.0.0.1') throw Error('Unexpected DNS peer')
      const { answer, end, mx } = read(question)
      if (answer.readUInt16BE(6) === 0) return
      // MX 的 UDP 响应明确设置截断位，促使解析器在同一回环端口重新发送 TCP 请求。
      if (mx) {
        answer[2] |= 2
        answer.writeUInt16BE(0, 6)
      }
      socket.send(mx ? answer.subarray(0, end) : answer, peer.port, '127.0.0.1')
    } catch (error) {
      failure.reject(error)
    }
  })
  try {
    socket.on('error', failure.reject)
    return await Promise.race([execute(socket.address().port), failure.promise])
  } finally {
    retry?.destroy()
  }
}

async function query(require, path, instance, cancel, port) {
  const assert = require('node:assert/strict')
  const api = path === 'node:dns.promises' ? require('node:dns').promises : require(path)
  const resolver = instance ? new api.Resolver({ timeout: 2000, tries: 1 }) : api
  const server = '127.0.0.1:' + port
  resolver.setServers([server])
  assert.deepEqual(resolver.getServers(), [server])
  if (instance) resolver.setLocalAddress('127.0.0.1')
  const run = (name, ...args) => {
    if (path !== 'node:dns') return resolver[name](...args)
    return new Promise((resolve, reject) => {
      let returned = false
      resolver[name](...args, (error, data) => {
        if (!returned) reject(Error('Early DNS callback'))
        else if (error) reject(error)
        else resolve(data)
      })
      returned = true
    })
  }
  const host = 'review.test'
  if (cancel) {
    const pending = run('resolve4', 'cancel.test')
    const rejected = assert.rejects(pending, { code: 'ECANCELLED' })
    assert.equal(resolver.cancel(), undefined)
    await rejected
    assert.deepEqual(await run('resolve4', host), ['127.0.0.42'])
    return 'cancelled'
  }
  assert.deepEqual(await run('resolve', host, 'A'), ['127.0.0.42'])
  const { PerformanceObserver } = require('node:perf_hooks')
  const timings = []
  const observer = new PerformanceObserver(list => timings.push(...list.getEntries()))
  observer.observe({ type: 'dns' })
  try {
    const results = await run('resolve4', host, { ttl: true })
    assert.deepEqual(results, [{ address: '127.0.0.42', ttl: 30 }])
    await new Promise(resolve => setImmediate(resolve))
    timings.push(...observer.takeRecords())
    assert.equal(timings.length, 1)
    assert.equal(timings[0].name, 'queryA')
    assert.equal(timings[0].entryType, 'dns')
    assert.ok(timings[0].duration >= 0)
    assert.deepEqual(timings[0].detail, { host, ttl: true, result: results })
  } finally {
    observer.disconnect()
  }
  assert.deepEqual(await run('resolve6', host, { ttl: true }), [{ address: '::1', ttl: 30 }])
  assert.deepEqual(await run('resolveNs', host), ['ns.review.test'])
  assert.deepEqual(await run('resolveCname', host), ['alias.review.test'])
  assert.deepEqual(await run('resolveMx', host), [{ exchange: 'mail.review.test', priority: 7, type: 'MX' }])
  assert.deepEqual(await run('resolveTxt', host), [['alpha', 'beta']])
  assert.deepEqual(await run('resolveSrv', host), [{ name: 'api.review.test', port: 1234, priority: 1, weight: 2, type: 'SRV' }])
  assert.deepEqual(await run('resolveSoa', host), {
    nsname: 'ns.review.test', hostmaster: 'admin.review.test', serial: 1, refresh: 2, retry: 3, expire: 4, minttl: 5, type: undefined,
  })
  assert.deepEqual(await run('resolveNaptr', host), [
    { order: 9, preference: 6, flags: 's', service: 'test', regexp: '', replacement: 'service.review.test', type: undefined },
  ])
  assert.deepEqual(await run('resolveCaa', host), [{ critical: 0, type: 'CAA', issue: 'ca.review.test' }])
  const [tlsa] = await run('resolveTlsa', host)
  assert.ok(tlsa.data instanceof ArrayBuffer)
  assert.deepEqual({ ...tlsa, data: [...new Uint8Array(tlsa.data)] }, { certUsage: 3, selector: 1, match: 0, data: [0, 128, 255] })
  assert.deepEqual(await run('resolvePtr', host), ['host.review.test'])
  assert.deepEqual(await run('reverse', '127.0.0.42'), ['host.review.test'])
  const all = await run('resolveAny', host)
  assert.deepEqual(all, [
    { type: 'A', address: '127.0.0.42', ttl: 30 }, { type: 'AAAA', address: '::1', ttl: 30 },
    { type: 'MX', priority: 7, exchange: 'mail.review.test' }, { type: 'TXT', entries: ['alpha', 'beta'] },
  ])
  return all
}

async function echo(require, execute) {
  const { once } = require('node:events')
  const socket = require('node:dgram').createSocket('udp4')
  socket.bind(0, '127.0.0.1')
  await once(socket, 'listening')
  const messages = []
  socket.on('message', (data, remote) => {
    if (remote.address !== '127.0.0.1') return
    messages.push(data.toString('hex'))
    socket.send(data, remote.port, '127.0.0.1')
  })
  try {
    const result = await execute(socket.address().port)
    require('node:assert/strict').deepEqual(messages, ['00ff2a', '6f6b'])
    return result
  } finally {
    await new Promise(resolve => socket.close(resolve))
  }
}

// 保留脚本入口的 require 绑定，让通用同步调用转换识别 UDP 接收者。
async function datagram(port, sync) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const dgram = require('node:dgram')
  const host = '127.0.0.1'
  const socket = dgram.createSocket('udp4')
  const errors = []
  socket.on('error', error => errors.push(error.code))
  const response = async (expected, send) => {
    const reply = once(socket, 'message')
    const count = await new Promise((resolve, reject) => {
      const returned = send((error, size) => error ? reject(error) : resolve(size))
      assert.equal(returned, undefined)
    })
    assert.equal(count, expected.length)
    const [data, remote] = await reply
    assert.deepEqual(data, expected)
    assert.deepEqual(remote, { family: 'IPv4', address: host, port, size: expected.length })
    assert.equal(socket.getSendQueueSize(), 0)
    assert.equal(socket.getSendQueueCount(), 0)
  }
  let closed = false
  try {
    const ready = once(socket, 'listening')
    if (sync) {
      const local = socket.bindSync({ address: host, port: 0 })
      assert.deepEqual(socket.address(), local)
    } else assert.equal(socket.bind(0, host), socket)
    await ready
    const local = socket.address()
    assert.ok(local.port > 0)
    assert.equal(local.family, 'IPv4')
    assert.equal(local.address, host)
    assert.equal(socket.unref(), socket)
    assert.equal(socket.ref(), socket)
    assert.equal(socket.setBroadcast(false), undefined)
    assert.equal(socket.setTTL(33), 33)
    assert.equal(socket.setRecvBufferSize(16384), undefined)
    assert.equal(socket.setSendBufferSize(16384), undefined)
    assert.ok(socket.getRecvBufferSize() > 0)
    assert.ok(socket.getSendBufferSize() > 0)
    await response(Buffer.of(0, 255, 42), done => socket.sendto(Buffer.of(9, 0, 255, 42, 8), 1, 3, port, host, done))
    const linked = once(socket, 'connect')
    if (sync) assert.equal(socket.connectSync(port, host), undefined)
    else assert.equal(socket.connect(port, host), undefined)
    await linked
    assert.deepEqual(socket.remoteAddress(), { address: host, family: 'IPv4', port })
    await response(Buffer.from('ok'), done => socket.send([Buffer.from('o'), Buffer.from('k')], done))
    assert.equal(socket.disconnect(), undefined)
    assert.throws(() => socket.remoteAddress(), { code: 'ERR_SOCKET_DGRAM_NOT_CONNECTED' })
    assert.deepEqual(errors, [])
    const closing = once(socket, 'close')
    if (sync) assert.equal(await socket[Symbol.asyncDispose](), undefined)
    else assert.equal(socket.close(), socket)
    closed = true
    await closing
    return ['00ff2a', '6f6b']
  } finally {
    if (!closed) await socket[Symbol.asyncDispose]()
  }
}

// 单独验证已经授权的回环接口成员操作，不向组播目标发送数据。
async function memberships() {
  const assert = require('node:assert/strict')
  const dgram = require('node:dgram')
  const socket = dgram.createSocket('udp4')
  const address = '127.0.0.1'
  const group = '239.255.42.17'
  const errors = []
  socket.on('error', error => errors.push(error.code))
  try {
    const local = socket.bindSync({ address, port: 0 })
    assert.equal(local.address, address)
    assert.equal(socket.setMulticastTTL(2), 2)
    assert.equal(socket.setMulticastLoopback(true), true)
    assert.equal(socket.setMulticastInterface(address), undefined)
    assert.equal(socket.addMembership(group, address), undefined)
    assert.equal(socket.dropMembership(group, address), undefined)
    assert.equal(socket.addSourceSpecificMembership(address, group, address), undefined)
    assert.equal(socket.dropSourceSpecificMembership(address, group, address), undefined)
  } finally {
    await socket[Symbol.asyncDispose]()
  }
  assert.deepEqual(errors, [])
  return 'ok'
}

function datagramCases() {
  const prototype = ['node:dgram.Socket.prototype']
  const cases = [false, true].map(sync => {
    const source = 'const execute = port => (' + datagram.toString() + ')(port, ' + sync + ')\n' +
      'if (typeof udpFixturePort === "number") return await execute(udpFixturePort)\n' +
      'return await (' + echo.toString() + ')(require, execute)'
    return sample('dgram-' + (sync ? 'sync' : 'async'), source, [
      ['node:dgram.createSocket', 'call'],
      ...paths(prototype, ['address', 'remoteAddress', 'disconnect', 'send', 'sendto', 'unref', 'ref',
        'setBroadcast', 'setTTL', 'setRecvBufferSize', 'setSendBufferSize', 'getRecvBufferSize', 'getSendBufferSize',
        'getSendQueueSize', 'getSendQueueCount', ...(sync ? ['bindSync', 'connectSync'] : ['bind', 'connect', 'close'])]),
      ...(sync ? [['node:dgram.Socket.prototype[Symbol.asyncDispose]', 'call']] : []),
    ], 'dgram-review-loopback')
  })
  cases.push(sample('dgram-membership', 'return await (' + memberships.toString() + ')()',
    paths(prototype, ['setMulticastTTL', 'setMulticastLoopback', 'setMulticastInterface', 'addMembership',
      'dropMembership', 'addSourceSpecificMembership', 'dropSourceSpecificMembership']), 'dgram-review-loopback'))
  return cases
}

export function dnsReviewCases() {
  const cases = [
    ...streamAliasCases('node:dgram', ['Socket'], { Socket: ['udp4'] }).slice(0, 2),
    ...datagramCases(),
    sample('dns-local-service', 'return await (' + localService.toString() + ')(require)',
      paths(routes, ['lookupService']), 'dns-local-service'),
    sample('dns-literals', 'return await (' + literals.toString() + ')(require,' + JSON.stringify(codes) + ')', [
      ...paths(routes, Object.keys(codes), 'value'), ...paths(['node:dns'], ['ADDRCONFIG', 'ALL', 'V4MAPPED'], 'value'),
      ...paths(routes, ['lookup', 'setDefaultResultOrder', 'getDefaultResultOrder']),
      ['node:dns.promises', 'getter'],
    ]),
    sample('dns-udp-arguments', 'return await (' + invalidInputs.toString() + ')()', [
      ...paths(routes, ['lookupService'], 'error'),
      ...paths(['node:dgram.Socket.prototype'], ['addMembership', 'dropMembership',
        'addSourceSpecificMembership', 'dropSourceSpecificMembership'], 'error'),
    ]),
  ]
  const methods = ['getServers', 'setServers', 'resolve', 'resolve4', 'resolve6', 'resolveNs', 'resolveCname',
    'resolveMx', 'resolveTxt', 'resolveSrv', 'resolveSoa', 'resolveNaptr', 'resolveCaa', 'resolveTlsa', 'resolvePtr', 'reverse', 'resolveAny']
  for (const [i, route] of routes.entries()) {
    for (const variant of ['default', 'resolver', 'cancel']) {
      const instance = variant !== 'default'
      const cancel = variant === 'cancel'
      const id = 'dns-' + ['callback', 'namespace', 'promises'][i] + '-' + variant
      const entries = paths([route + (instance ? '.Resolver.prototype' : '')], cancel ? ['cancel'] : methods)
      if (instance && !cancel) entries.push([route + '.Resolver', 'constructor'], [route + '.Resolver.prototype.setLocalAddress', 'call'])
      const source = 'const execute = port => (' + query.toString() + ')(require, ' + JSON.stringify(route) + ', ' +
        instance + ', ' + cancel + ', port)\nif (typeof dnsFixturePort === "number") return await execute(dnsFixturePort)\n' +
        'return await (' + withDnsPair.toString() + ')(require, (server, socket) => (' +
        reference.toString() + ')(require, execute, server, socket))'
      cases.push(sample(id, source, entries, 'dns-review-loopback', answers()))
    }
  }
  return cases
}
