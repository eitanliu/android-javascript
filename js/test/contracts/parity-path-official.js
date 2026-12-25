const assert = require('node:assert/strict')
const path = require('node:path')
const query = require('node:querystring')
const url = require('node:url')
const { inspect } = require('node:util')

// 路径语义独立于实际运行设备，同一套校验在默认模式和内存卷都可运行。
assert.equal(path.win32.normalize('cache/../D:/file'), '.\\D:\\file')
assert.equal(path.win32.normalize('COM1:tmp/../log'), '.\\COM1:log')
assert.equal(path.win32.normalize('COM9.'), '.\\COM9.')
assert.equal(path.win32.normalize('COM9.log'), 'COM9.log')
assert.equal(path.win32.join('uploads', 'NUL:part', '..'), 'uploads\\NUL:part\\..')
assert.equal(path.win32.matchesGlob('dir\\alpha', 'dir\\[!ab]*'), false)
assert.equal(path.posix.matchesGlob('dir/gamma', 'dir/[!ab]*'), true)
assert.equal(path.format({ name: 'report', ext: 24 }), 'report.24')
for (const api of [path.posix, path.win32]) {
  assert.throws(() => api.basename('input', null), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(api.relative.length, 2)
  assert.equal(api.basename.length, 2)
}

// 查询串有独立的容错规则，不能和文件 URL 的原始字节接口混用。
const many = Array.from({ length: 1002 }, (_, i) => i + '=v').join('&')
for (const count of [Infinity, NaN, 0, -1]) {
  assert.equal(Object.keys(query.parse(many, null, null, { maxKeys: count })).length, 1002)
}
assert.equal(Object.keys(query.parse(many, null, null, { maxKeys: 'Infinity' })).length, 1000)
assert.equal(query.escape('\ud801test'), '%F0%90%91%B4est')
assert.throws(() => query.stringify({ value: '\udfff' }), { name: 'URIError', code: 'ERR_INVALID_URI' })
assert.equal(query.unescapeBuffer('é€%FF').toString('hex'), 'e9acff')
assert.equal(query.unescape('%ff+a', true), '� a')
assert.equal(query.parse('item=café%zz').item, 'café%zz')
const encoded = []
assert.equal(query.stringify({ x: [2, 3] }, null, null, {
  encodeURIComponent(value) {
    encoded.push(value)
    return value
  },
}), 'x=2&x=3')
assert.deepEqual(encoded, ['x', '2', '3'])

const file = url.pathToFileURL('/app/~|[x]^\\#?%', { windows: false })
assert.equal(file.href, 'file:///app/%7E%7C%5Bx%5D%5E%5C%23%3F%25')
assert.equal(url.fileURLToPath(file, { windows: false }), '/app/~|[x]^\\#?%')
const unc = url.pathToFileURL('\\\\例子.cn\\共享\\a b', { windows: true })
assert.equal(unc.href, 'file://xn--fsqu00a.cn/%E5%85%B1%E4%BA%AB/a%20b')
assert.equal(url.fileURLToPath(unc, { windows: true }), '\\\\例子.cn\\共享\\a b')
assert.equal(url.fileURLToPathBuffer('file:///D:%2F%ff', { windows: true }).toString('hex'), '443a2fff')
const encodedPath = new URL('file:///app/a%2Fb')
assert.throws(() => url.fileURLToPath(encodedPath), error =>
  error.code === 'ERR_INVALID_FILE_URL_PATH' && error.input === encodedPath)
assert.throws(() => url.pathToFileURL('\\\\bad@host\\share', { windows: true }), { code: 'ERR_INVALID_URL' })

// 格式化不修改原 URL。更换主机时旧认证信息不能随相对地址传递。
const target = new URL('https://user:pass@xn--fsqu00a.cn/x?a=b#x')
target.extra = 42
assert.equal(url.format(target, { unicode: true, search: false, auth: false, fragment: false }), 'https://例子.cn/x')
assert.equal(target.href, 'https://user:pass@xn--fsqu00a.cn/x?a=b#x')
assert.equal(url.urlToHttpOptions(target).extra, 42)
assert.equal(url.resolve('https://u:p@first.example/a', 'https://second.example/b'), 'https://second.example/b')
assert.equal(url.resolve('https://example.org', 'file:///tmp/name'), 'file:///tmp/name')
assert.equal(Object.getPrototypeOf(url.parse('/search?x=1', true).query), null)
assert.equal(url.format({ protocol: 'wss:', hostname: '[::1]', pathname: 'p?x', search: 'k=#a#b' }),
  'wss://[::1]/p%3Fx?k=%23a%23b')
assert.throws(() => URL.revokeObjectURL(), { code: 'ERR_MISSING_ARGS' })
assert.throws(() => new URL('relative'), { code: 'ERR_INVALID_URL', input: 'relative' })
assert.throws(() => new URLSearchParams([['one']]), { code: 'ERR_INVALID_TUPLE' })
assert.throws(() => target.searchParams.get(), { code: 'ERR_MISSING_ARGS' })
const entries = new URLSearchParams('a=1&b=2').entries()
assert.deepEqual(entries.next().value, ['a', '1'])
assert.equal(inspect(entries), "URLSearchParams Iterator { [ 'b', '2' ] }")
assert.deepEqual(entries.next().value, ['b', '2'])
assert.equal(URLPattern, url.URLPattern)
const pattern = new URLPattern({ pathname: '/:id' })
assert.equal(pattern.exec({ pathname: '/abc' }).pathname.groups.id, 'abc')
assert.throws(() => pattern.test(3), { code: 'ERR_INVALID_ARG_TYPE' })
'ok'
