const assert = require('node:assert/strict')
const { inspect } = require('node:util')

// URL 的隐藏快照按最新序列化结果计算，空查询和空片段仍有起始位置。
class Address extends URL {}
const url = new Address('https://x:y@[::1]:88/p?q#f')
const keys = Reflect.ownKeys(url)
const hidden = inspect(url, { showHidden: true, getters: true })
assert.match(hidden, /^Address \{/)
assert.match(hidden, /Symbol\(context\): URLContext \{/)
for (const [field, value] of Object.entries({
  protocol_end: 6, username_end: 9, host_start: 11, host_end: 17, pathname_start: 20,
  search_start: 22, hash_start: 24, port: 88, scheme_type: 2,
})) {
  assert.ok(hidden.includes(field + ': ' + value + ','))
}
assert.ok(hidden.includes('[hasHash]: [Getter: true]'))
assert.deepEqual(Reflect.ownKeys(url), keys)
assert.equal(inspect({ address: url }, { depth: 0 }), '{ address: Address [URL] {} }')
assert.equal(url[inspect.custom](-1, {}), url)
url.href = 'https://a:0/?#'
const updated = inspect(url, { showHidden: true })
assert.match(updated, /search_start: 12,\s+hash_start: 13,\s+port: 0,/)
url.searchParams.append('x', 'a b')
const changed = inspect(url, { showHidden: true })
assert.ok(changed.includes("href: 'https://a:0/?x=a+b#'"))
assert.ok(changed.includes('hash_start: ' + url.href.indexOf('#')))
const opaque = inspect(new URL('data:text/plain,a#b?c'), { showHidden: true })
assert.match(opaque, /search_start: 4294967295,\s+hash_start: 17,/)

// 分隔符计入换行宽度，类型前缀和 ANSI 颜色不计入。读取参数列表不能调用子类覆盖的迭代器。
class Params extends URLSearchParams {
  [Symbol.iterator]() {
    throw new Error('unexpected public iteration')
  }
}
const params = new Params('a=1&b=2')
assert.equal(inspect(params, { breakLength: 22 }), "Params { 'a' => '1', 'b' => '2' }")
assert.equal(inspect(params, { breakLength: 21 }), "Params {\n  'a' => '1',\n  'b' => '2' }")
assert.ok(!inspect(params, { breakLength: 22, colors: true }).includes('\n'))
assert.equal(inspect(params, { depth: -1, colors: true }), '\u001b[36m[Object]\u001b[39m')
const iterator = params.entries()
assert.equal(inspect(iterator, { depth: 0 }), 'URLSearchParams Iterator { [Array], [Array] }')
assert.deepEqual(iterator.next().value, ['a', '1'])
params.append('a', '3')
assert.equal(inspect(iterator), "URLSearchParams Iterator { [ 'b', '2' ], [ 'a', '3' ] }")
assert.deepEqual(iterator.next().value, ['b', '2'])
assert.throws(() => iterator[inspect.custom].call({}, 1, {}), { code: 'ERR_INVALID_THIS' })
'ok'
