const assert = require('node:assert/strict')
const dns = require('node:dns')
const promises = require('node:dns/promises')
const { promisify } = require('node:util')

// 标志只从回调模块导出，Promise 入口仍然接受相同的 hints。字面量无需访问外部 DNS。
const namespace = await import('node:dns/promises')
for (const name of ['ADDRCONFIG', 'ALL', 'V4MAPPED']) {
  assert.equal(typeof dns[name], 'number')
  for (const api of [promises, dns.promises, namespace]) assert.equal(name in api, false)
}
const hints = dns.ADDRCONFIG | dns.ALL | dns.V4MAPPED
assert.deepEqual(await promises.lookup('::1', { hints }), { address: '::1', family: 6 })

// 每次包装原函数都创建独立入口。保留函数元数据、命名结果和调用者显式配置的覆盖方法。
for (const fn of [dns.lookup, dns.lookupService]) {
  assert.equal(promisify.custom in fn, false)
  const wrapped = promisify(fn)
  assert.notEqual(wrapped, promisify(fn))
  assert.equal(promisify(wrapped), wrapped)
  assert.equal(wrapped.length, 3)
  assert.equal(wrapped.name, fn.name)
  assert.equal(wrapped.prototype, fn.prototype)
}
await assert.rejects(promisify(dns.lookupService)('127.0.0.1'), { code: 'ERR_MISSING_ARGS' })
const original = dns.lookup
const wrapped = promisify(original)
try {
  const replacement = async () => 'custom'
  original[promisify.custom] = replacement
  assert.equal(promisify(original), replacement)
  dns.lookup = () => assert.fail('Changed lookup must not replace an existing wrapper')
  assert.deepEqual(await wrapped('127.0.0.1'), { address: '127.0.0.1', family: 4 })
} finally {
  delete original[promisify.custom]
  dns.lookup = original
}

// 两种解析器共享原型上的配置方法，每个实例的服务器列表独立。
const base = Object.getPrototypeOf(dns.Resolver.prototype)
assert.equal(base, Object.getPrototypeOf(promises.Resolver.prototype))
assert.equal(base.constructor.name, 'ResolverBase')
assert.notEqual(dns.Resolver, promises.Resolver)
const first = new dns.Resolver()
const second = new promises.Resolver()
first.setServers(['127.0.0.1'])
second.setServers(['[::1]:5353'])
assert.deepEqual(first.getServers(), ['127.0.0.1'])
assert.deepEqual(second.getServers(), ['[::1]:5353'])
for (const api of [dns, promises]) {
  assert.equal(api.Resolver.name, 'Resolver')
  assert.equal(api.setServers.name, 'defaultResolverSetServers')
  assert.throws(() => new api.Resolver({ maxTimeout: -1 }), /ERR_OUT_OF_RANGE/)
  assert.equal(api.Resolver.length, 0)
  assert.equal(api.lookup.length, api === dns ? 3 : 2)
  assert.equal(api.resolve.length, api === dns ? 3 : 2)
  for (const name of ['resolve4', 'resolve6', 'resolveAny', 'resolveTxt', 'reverse']) {
    assert.equal(api[name].length, 2)
    assert.equal(api.Resolver.prototype[name].length, 2)
    assert.ok(Object.hasOwn(api.Resolver.prototype, name))
  }
  assert.equal(api.resolve4.name, 'bound queryA')
  assert.equal(api.resolve6.name, 'bound queryAaaa')
  assert.equal(api.reverse.name, 'bound getHostByAddr')
  assert.throws(() => api.setDefaultResultOrder('first'), { code: 'ERR_INVALID_ARG_VALUE' })
  assert.throws(() => api.lookupService(), { code: 'ERR_MISSING_ARGS' })
}

// 仅使用本地字面量和无效参数，不启动 DNS 查询。Promise 接口的参数错误也必须立即抛出。
const callback = () => {}
for (const api of [dns, first, promises, second]) {
  assert.throws(() => api.resolve('127.0.0.1', 'aaaa'), { code: 'ERR_INVALID_ARG_VALUE' })
  assert.throws(() => api.resolve('127.0.0.1', 4), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => api.resolve4(null, callback), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => api.resolve6('::1\0', callback), { code: 'ERR_INVALID_ARG_VALUE' })
  assert.throws(() => api.reverse(123, callback), { code: 'ERR_INVALID_ARG_TYPE' })
}
assert.throws(() => dns.resolve4('127.0.0.1', { ttl: true }), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => dns.resolve6('::1', {}, null), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => dns.resolve('127.0.0.1'), { code: 'ERR_INVALID_ARG_TYPE' })
const invalidAddress = { code: 'EINVAL', syscall: 'getHostByAddr', hostname: 'invalid' }
assert.throws(() => dns.reverse('invalid', callback), invalidAddress)
await assert.rejects(promises.reverse('invalid'), invalidAddress)
for (const [options, code] of [
  [5, 'ERR_INVALID_ARG_VALUE'], [{ hints: -1 }, 'ERR_INVALID_ARG_VALUE'],
  [{ order: 'first' }, 'ERR_INVALID_ARG_VALUE'], [{ verbatim: 0 }, 'ERR_INVALID_ARG_TYPE'],
  [{ all: 1 }, 'ERR_INVALID_ARG_TYPE'], [{ hints: '0' }, 'ERR_INVALID_ARG_TYPE'],
]) {
  assert.throws(() => dns.lookup('::1', options, callback), { code })
  assert.throws(() => promises.lookup('::1', options), { code })
}
assert.throws(() => promises.lookup('::1', { family: 'IPv6' }), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => promises.lookupService('127.0.0.1', 65536), { code: 'ERR_SOCKET_BAD_PORT' })
assert.throws(() => dns.lookupService('invalid', 80, callback), { code: 'ERR_INVALID_ARG_VALUE' })

// 字面量的实际地址族优先于过滤选项，回调不能在 lookup 返回前触发。
for (const [address, family] of [['127.0.0.1', 4], ['::1', 6]]) {
  const other = family === 4 ? 6 : 4
  const literal = { address, family }
  assert.deepEqual(await promises.lookup(address, other), literal)
  assert.deepEqual(await promises.lookup(address, { all: true, order: 'ipv4first' }), [literal])
  assert.deepEqual(await promisify(dns.lookup)(address, { family: 'IPv' + other }), literal)
  assert.deepEqual(await promisify(dns.lookup)(address, { all: true }), [literal])
  let returned = false
  const values = await new Promise(resolve => {
    const result = dns.lookup(address, (error, ip, version) => resolve([returned, error, ip, version]))
    assert.deepEqual(result, {})
    returned = true
  })
  assert.deepEqual(values, [true, null, address, family])
}
'ok'
