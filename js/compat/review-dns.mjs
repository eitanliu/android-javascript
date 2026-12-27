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

// 数值地址直接返回，不调用系统解析器。lookupService 只检查同步参数拒绝，不查询宿主服务表。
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
    const args = api === dns ? ['not-an-address', 80, () => {}] : ['not-an-address', 80]
    assert.throws(() => api.lookupService(...args), { code: 'ERR_INVALID_ARG_VALUE' })
  }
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

async function reference(require, execute) {
  const { once } = require('node:events')
  const { readFileSync } = require('node:fs')
  const socket = require('node:dgram').createSocket('udp4')
  const failure = Promise.withResolvers()
  let retry
  const read = question => {
    const end = question.indexOf(0, 12) + 5
    const key = question.subarray(12, end).toString('hex')
    const answer = readFileSync('answers/' + key + '.bin')
    question.copy(answer, 0, 0, 2)
    return { answer, end, mx: question.readUInt16BE(end - 4) === 15 }
  }
  const server = require('node:net').createServer(peer => {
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
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    socket.bind(server.address().port, '127.0.0.1')
    await once(socket, 'listening')
    socket.on('error', failure.reject)
    return await Promise.race([execute(socket.address().port), failure.promise])
  } finally {
    retry?.destroy()
    await Promise.all([new Promise(resolve => socket.close(resolve)), new Promise(resolve => server.close(resolve))])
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
  assert.deepEqual(await run('resolve4', host, { ttl: true }), [{ address: '127.0.0.42', ttl: 30 }])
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

export function dnsReviewCases() {
  const cases = [
    ...streamAliasCases('node:dgram', ['Socket'], { Socket: ['udp4'] }).slice(0, 2),
    sample('dns-literals', 'return await (' + literals.toString() + ')(require,' + JSON.stringify(codes) + ')', [
      ...paths(routes, Object.keys(codes), 'value'), ...paths(['node:dns'], ['ADDRCONFIG', 'ALL', 'V4MAPPED'], 'value'),
      ...paths(routes, ['lookup', 'setDefaultResultOrder', 'getDefaultResultOrder']),
      ...paths(routes, ['lookupService'], 'error'), ['node:dns.promises', 'getter'],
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
        'return await (' + reference.toString() + ')(require, execute)'
      cases.push(sample(id, source, entries, 'dns-review-loopback', answers()))
    }
  }
  return cases
}
