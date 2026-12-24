// 仅连接测试进程提供的回环 DNS 地址。首个 UDP 应答带截断标记，完整结果从同端口 TCP 取得。
module.exports = async function query(server) {
  const assert = require('node:assert/strict')
  const dns = require('node:dns/promises')
  const resolver = new dns.Resolver({ timeout: 1000, tries: 1 })
  resolver.setServers([server])
  assert.deepStrictEqual(resolver.getServers(), [server])
  assert.deepStrictEqual(await resolver.resolve4('example.test', { ttl: true }), [{ address: '192.0.2.42', ttl: 30 }])
  assert.deepStrictEqual(await resolver.resolve4('second.test'), ['192.0.2.42'])
  await assert.rejects(resolver.resolve4('missing.test'), { code: 'ENOTFOUND', syscall: 'queryA', hostname: 'missing.test' })
  const limited = new dns.Resolver({ timeout: 120, maxTimeout: 180, tries: 2 })
  limited.setServers([server])
  await assert.rejects(limited.resolve4('timeout.test'), { code: 'ETIMEOUT', syscall: 'queryA', hostname: 'timeout.test' })
  const pending = resolver.resolve4('cancel.test')
  resolver.cancel()
  await assert.rejects(pending, { code: 'ECANCELLED' })
  return 'ok'
}
