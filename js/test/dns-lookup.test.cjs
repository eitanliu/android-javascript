const assert = require('node:assert/strict')
const dns = require('node:dns')
const fs = require('node:fs')
const { test } = require('node:test')
const ipaddr = require('ipaddr.js')
const sandbox = require('./sandbox.cjs')

// 只使用本机 hosts 中已映射的 localhost。单栈夹具从真实地址列表筛选，不能为测试生成地址。
test('lookupMapsOnlyReturnedIpv4Addresses', async t => {
  const hosts = fs.readFileSync('/etc/hosts', 'utf8')
  if (!/^\s*127\.0\.0\.1\s+localhost(?:\s|$)/m.test(hosts)) return t.skip('No IPv4 localhost entry')
  const both = /^\s*::1\s+localhost(?:\s|$)/m.test(hosts)
  const addresses = await dns.promises.lookup('localhost', { family: both ? 0 : 4, all: true })
  const v4 = addresses.filter(item => item.family === 4)
  assert.ok(v4.length)
  let candidates = v4
  const requests = []
  const run = await sandbox({}, {}, {
    socketTransport(method, name, family) {
      assert.equal(method, 'lookup')
      assert.equal(name, 'localhost')
      requests.push(family)
      const result = candidates.filter(item => !family || item.family === family)
      if (!result.length) throw Error('ENOTFOUND')
      return result.map(item => item.family === 6
        ? { address: ipaddr.parse(item.address).toNormalizedString(), family: 6 }
        : item)
    },
  })
  t.after(run.close)
  const single = await run(`
    const dns = require('node:dns')
    const options = { family: 6, hints: dns.V4MAPPED, all: true }
    const all = await dns.promises.lookup('localhost', options)
    const first = await require('node:util').promisify(dns.lookup)('localhost', { ...options, all: false })
    const check = require('node:assert/strict')
    await check.rejects(dns.promises.lookup('localhost', { family: 6, hints: dns.ALL }), {
      code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname: 'localhost',
    })
    check.deepEqual(await dns.promises.lookup('127.0.0.1', options), [{ address: '127.0.0.1', family: 4 }])
    return JSON.stringify([all, first])
  `, true)
  const mapped = v4.map(item => ({ address: '::ffff:' + item.address, family: 6 }))
  assert.deepEqual(JSON.parse(single), [mapped, mapped[0]])
  assert.deepEqual(requests, [0, 0, 6])
  if (!addresses.some(item => item.family === 6)) return
  candidates = addresses
  for (const hints of [dns.V4MAPPED, dns.V4MAPPED | dns.ALL]) {
    const options = { family: 6, hints, all: true }
    const expected = await dns.promises.lookup('localhost', options)
    const actual = await run(`
      const api = require('node:dns/promises')
      return JSON.stringify(await api.lookup('localhost', ${JSON.stringify(options)}))
    `, true)
    const values = JSON.parse(actual)
    assert.ok(values.every(item => item.family === 6))
    assert.deepEqual(values.map(item => item.address).sort(), expected.map(item => item.address).sort())
  }
})

// 反查失败须保留系统调用及原 IP，未授权时不能仅凭端口返回服务名。
test('lookupServicePreservesHostFailures', async t => {
  const run = await sandbox({}, {}, {
    socketTransport(method, ip) {
      assert.equal(method, 'reverse')
      if (ip === '127.0.0.1') throw Error('ENOTFOUND')
      throw Object.assign(Error('DNS lookup denied'), { code: 'EACCES' })
    },
  })
  t.after(run.close)
  const result = await run(`
    const api = require('node:dns/promises')
    const assert = require('node:assert/strict')
    await assert.rejects(api.lookupService('127.0.0.1', 80), {
      code: 'ENOTFOUND', syscall: 'getnameinfo', hostname: '127.0.0.1',
    })
    await assert.rejects(api.lookupService('::1', 80), { code: 'EACCES', message: 'DNS lookup denied' })
    return 'ok'
  `, true)
  assert.equal(result, 'ok')
})
