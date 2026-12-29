// 同一个函数可能通过不同的模块路径导出。按各个入口分别执行，避免依靠函数身份推断行为。
function review(name, module, check, types, ...args) {
  const id = 'behavior/review-' + name
  const verificationTypes = {}
  for (const [type, entries] of Object.entries(types)) {
    for (const entry of entries) verificationTypes[entry.startsWith('node:') ? entry : module + '.' + entry] = type
  }
  const apis = Object.keys(verificationTypes)
  const modules = [...new Set(apis.map(path => path.split('.')[0]))]
  return {
    id, filename: id + '.cjs', category: 'behavior', modules,
    apis, verifiedApis: apis, verificationTypes,
    source: 'return await (' + check.toString() + ')(require, ...' + JSON.stringify(args) + ')',
  }
}

// 使用完整盘符和绝对目录，跨系统核对路径算法时不引入宿主工作目录。
function checkPath(require, entry, windows, calls) {
  const assert = require('node:assert/strict')
  const [module, key] = entry.split('.')
  const path = key ? require(module)[key] : require(module)
  const sep = windows ? '\\' : '/'
  const root = windows ? 'D:\\' : '/'
  const dir = root + '目录'
  const file = dir + sep + 'test.tar.gz'
  assert.equal(path.sep, sep)
  assert.equal(path.delimiter, windows ? ';' : ':')
  assert.equal(path.posix, require('node:path/posix'))
  assert.equal(path.win32, require('node:path/win32'))
  assert.equal(path.resolve(root, '目录', 'x', '..', 'test.tar.gz'), file)
  assert.equal(path.normalize(dir + '//./sub/../'), dir + sep)
  assert.equal(path.isAbsolute(file), true)
  assert.equal(path.isAbsolute('D:file'), false)
  assert.equal(path.join(root, '', '目录', 'test.tar.gz'), file)
  assert.equal(path.relative(dir + sep + 'a', file), '..' + sep + 'test.tar.gz')
  assert.equal(path.toNamespacedPath(file), windows ? '\\\\?\\' + file : file)
  assert.equal(path.toNamespacedPath(null), null)
  assert.equal(path.dirname(file), dir)
  assert.equal(path.basename(file, '.gz'), 'test.tar')
  assert.equal(path.extname(file), '.gz')
  assert.equal(path.extname('.hidden'), '')
  assert.equal(path.format({ dir, name: 'test.tar', ext: 'gz' }), file)
  assert.deepEqual(path.parse(file), { root, dir, base: 'test.tar.gz', name: 'test.tar', ext: '.gz' })
  assert.equal(path.matchesGlob('x' + sep + 'test.tar.gz', '**/*.gz'), true)
  assert.equal(path.matchesGlob('.x/test.tar.gz', '**/*.gz'), false)
  for (const name of calls) {
    if (name !== 'toNamespacedPath') assert.throws(() => path[name](null), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  return 'ok'
}

function checkQuerystring(require) {
  const assert = require('node:assert/strict')
  const qs = require('node:querystring')
  assert.equal(qs.escape('雪 +'), '%E9%9B%AA%20%2B')
  assert.throws(() => qs.escape('\ud800'), { code: 'ERR_INVALID_URI' })
  assert.equal(qs.unescape('%c0%af+a', true), '�� a')
  assert.deepEqual([...qs.unescapeBuffer('%ff+A%4x', true)], [255, 32, 65, 37, 52, 120])
  for (const name of ['parse', 'decode']) {
    const data = qs[name]('k==a+b;;k==%2B;;__proto__==1;;extra==2', ';;', '==', { maxKeys: 3 })
    assert.equal(Object.getPrototypeOf(data), null)
    assert.deepEqual(data.k, ['a b', '+'])
    assert.equal(data.__proto__, '1')
    assert.equal('extra' in data, false)
    assert.equal(qs[name]('x=%ff').x, '�')
    assert.deepEqual(Object.keys(qs[name](null)), [])
  }
  for (const name of ['stringify', 'encode']) {
    assert.equal(qs[name]({ k: [1, '+'], n: 3n, bad: Infinity }, ';', ':'), 'k:1;k:%2B;n:3;bad:')
    assert.equal(qs[name](null), '')
  }
  return 'ok'
}

function checkPunycode(require) {
  const assert = require('node:assert/strict')
  const code = require('node:punycode')
  assert.equal(code.encode('例子'), 'fsqu00a')
  assert.equal(code.decode('fsqu00a'), '例子')
  assert.throws(() => code.decode('%'), RangeError)
  assert.equal(code.toASCII('你好@例子。测试'), '你好@xn--fsqu00a.xn--0zwm56d')
  assert.equal(code.toUnicode('xn--fsqu00a.xn--0zwm56d'), '例子.测试')
  assert.deepEqual(code.ucs2.decode('A💡\ud800'), [65, 0x1f4a1, 0xd800])
  assert.equal(code.ucs2.encode([65, 0x1f4a1]), 'A💡')
  return 'ok'
}

async function checkVersion(require) {
  const assert = require('node:assert/strict')
  const code = require('node:punycode')
  const { version } = code
  assert.match(version, /^\d+\.\d+\.\d+$/)
  assert.equal(require('punycode'), code)
  assert.equal((await import('node:punycode')).version, version)
  return version
}

// 除了最终解码结果，核对半个字符跨两次写入期间的缓存状态和结束时的清理。
function checkStringDecoder(require) {
  const assert = require('node:assert/strict')
  const { StringDecoder } = require('node:string_decoder')
  const decoder = new StringDecoder('utf-8')
  const bytes = Buffer.from('a💡!')
  assert.equal(decoder.write(bytes.subarray(0, 3)), 'a')
  assert.equal(decoder.lastNeed, 2)
  assert.equal(decoder.lastTotal, 4)
  assert.deepEqual([...decoder.lastChar.subarray(0, 2)], [240, 159])
  assert.equal(decoder.end(bytes.subarray(3)), '💡!')
  assert.equal(decoder.lastNeed, 0)
  assert.equal(decoder.lastTotal, 0)
  assert.equal(decoder.write(bytes.subarray(1, 2)), '')
  assert.equal(decoder.text(bytes, 1), '💡!')
  assert.equal(decoder.end(bytes.subarray(1, 3)), '�')
  assert.throws(() => decoder.write(3), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => new StringDecoder('bad'), { code: 'ERR_UNKNOWN_ENCODING' })
  return 'ok'
}

function checkLegacyUrl(require) {
  const assert = require('node:assert/strict')
  const url = require('node:url')
  const input = 'https://EXAMPLE.org:8443/a/b?q=1&q=2#h'
  const address = new url.Url()
  assert.equal(address.parse(input, true), address)
  assert.deepEqual(address.query.q, ['1', '2'])
  assert.equal(address.format(), 'https://example.org:8443/a/b?q=1&q=2#h')
  assert.equal(address.resolve('../x'), 'https://example.org:8443/x')
  assert.equal(address.resolveObject('?new').path, '/a/b?new')
  const host = new url.Url()
  host.host = 'site.test:8443'
  host.parseHost()
  assert.equal(host.hostname, 'site.test')
  assert.equal(host.port, '8443')
  assert.equal(url.parse(input).query, 'q=1&q=2')
  assert.equal(url.format({ protocol: 'https', host: 'example.org', query: { q: 'a b' } }), 'https://example.org?q=a%20b')
  assert.equal(url.resolve(input, '../x'), 'https://example.org:8443/x')
  assert.equal(url.resolveObject(input, '/x').href, 'https://example.org:8443/x')
  assert.throws(() => url.parse(1), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => url.format(null), { code: 'ERR_INVALID_ARG_TYPE' })
  return 'ok'
}

function checkUrl(require) {
  const assert = require('node:assert/strict')
  const { URL } = require('node:url')
  const address = new URL('http://localhost')
  address.protocol = 'https'
  address.host = 'example.org:81'
  address.hostname = 'site.example'
  address.port = '8443'
  address.username = 'a b'
  address.password = 'c:d'
  address.pathname = '/a b'
  address.search = '?n=1'
  address.hash = 'part'
  const href = 'https://a%20b:c%3Ad@site.example:8443/a%20b?n=1#part'
  assert.equal(address[Symbol.toStringTag], 'URL')
  assert.equal(address.origin, 'https://site.example:8443')
  assert.equal(address.protocol, 'https:')
  assert.equal(address.host, 'site.example:8443')
  assert.equal(address.hostname, 'site.example')
  assert.equal(address.port, '8443')
  assert.equal(address.username, 'a%20b')
  assert.equal(address.password, 'c%3Ad')
  assert.equal(address.pathname, '/a%20b')
  assert.equal(address.search, '?n=1')
  assert.equal(address.hash, '#part')
  assert.equal(address.toString(), href)
  assert.equal(address.href, href)
  assert.equal(address.toJSON(), href)
  assert.ok(address[Symbol.for('nodejs.util.inspect.custom')](1, {}).includes(href))
  assert.equal(URL.parse('next', address).pathname, '/next')
  assert.equal(URL.parse(':'), null)
  assert.equal(URL.canParse('next', address), true)
  assert.equal(URL.canParse(':'), false)
  const params = address.searchParams
  address.href = 'https://example.org/?n=2'
  assert.equal(address.searchParams, params)
  assert.equal(params.get('n'), '2')
  assert.throws(() => new URL('/'), { code: 'ERR_INVALID_URL' })
  assert.throws(() => { address.href = ':' }, { code: 'ERR_INVALID_URL' })
  assert.throws(() => URL.parse(), { code: 'ERR_MISSING_ARGS' })
  assert.throws(() => URL.canParse(), { code: 'ERR_MISSING_ARGS' })
  return 'ok'
}

function checkParams(require) {
  const assert = require('node:assert/strict')
  const { URLSearchParams } = require('node:url')
  const params = new URLSearchParams('?z=1&a=a+b&z=2')
  assert.equal(params[Symbol.toStringTag], 'URLSearchParams')
  params.append('z', '1')
  assert.equal(params.size, 4)
  assert.deepEqual(params.getAll('z'), ['1', '2', '1'])
  assert.equal(params.get('a'), 'a b')
  params.delete('z', '1')
  assert.equal(params.has('z', '1'), false)
  params.set('a', '+')
  params.sort()
  const expected = [['a', '+'], ['z', '2']]
  assert.deepEqual([...params.entries()], expected)
  assert.deepEqual([...params.keys()], ['a', 'z'])
  assert.deepEqual([...params.values()], ['+', '2'])
  assert.deepEqual([...params[Symbol.iterator]()], expected)
  const visited = []
  params.forEach((value, key, owner) => {
    assert.equal(owner, params)
    visited.push([key, value])
  })
  assert.deepEqual(visited, expected)
  assert.equal(params.toString(), 'a=%2B&z=2')
  const inspect = Symbol.for('nodejs.util.inspect.custom')
  assert.equal(params[inspect](1, { breakLength: 100 }), "URLSearchParams { 'a' => '+', 'z' => '2' }")
  assert.throws(() => new URLSearchParams([['a']]), { code: 'ERR_INVALID_TUPLE' })
  for (const name of ['get', 'getAll', 'append', 'set', 'has', 'delete']) {
    assert.throws(() => params[name](), { code: 'ERR_MISSING_ARGS' })
  }
  assert.throws(() => params.forEach(1), { code: 'ERR_INVALID_ARG_TYPE' })
  return 'ok'
}

function checkPattern(require) {
  const assert = require('node:assert/strict')
  const { URLPattern } = require('node:url')
  const pattern = new URLPattern({ protocol: 'https', hostname: ':sub.example.org', pathname: '/books/:id(\\d+)' })
  assert.equal(pattern[Symbol.toStringTag], 'URLPattern')
  assert.equal(pattern.protocol, 'https')
  assert.equal(pattern.hostname, ':sub.example.org')
  assert.equal(pattern.pathname, '/books/:id(\\d+)')
  for (const key of ['username', 'password', 'port', 'search', 'hash']) assert.equal(pattern[key], '*')
  assert.equal(pattern.hasRegExpGroups, true)
  const match = 'https://a.example.org/books/42'
  assert.equal(pattern.test(match), true)
  assert.equal(pattern.test(match + 'x'), false)
  assert.equal(pattern.exec(match).pathname.groups.id, '42')
  assert.equal(pattern.exec(match + 'x'), null)
  assert.throws(() => new URLPattern('/relative'), { code: 'ERR_INVALID_URL_PATTERN' })
  return 'ok'
}

function checkConversions(require) {
  const assert = require('node:assert/strict')
  const url = require('node:url')
  assert.equal(url.domainToASCII('例子.测试'), 'xn--fsqu00a.xn--0zwm56d')
  assert.equal(url.domainToUnicode('xn--fsqu00a.xn--0zwm56d'), '例子.测试')
  for (const name of ['domainToASCII', 'domainToUnicode']) {
    assert.equal(url[name]('bad host'), '')
    assert.throws(() => url[name](), { code: 'ERR_MISSING_ARGS' })
  }
  const path = '/tmp/a #?%/雪'
  const file = url.pathToFileURL(path)
  assert.equal(file.href, 'file:///tmp/a%20%23%3F%25/%E9%9B%AA')
  assert.equal(url.fileURLToPath(file), path)
  assert.equal(url.fileURLToPath('file:///D:/a%20b', { windows: true }), 'D:\\a b')
  assert.deepEqual([...url.fileURLToPathBuffer('file:///a%ff')], [47, 97, 255])
  assert.throws(() => url.fileURLToPath('file:///a%2fb'), { code: 'ERR_INVALID_FILE_URL_PATH' })
  assert.throws(() => url.fileURLToPathBuffer('http://x'), { code: 'ERR_INVALID_URL_SCHEME' })
  assert.throws(() => url.pathToFileURL(1), { code: 'ERR_INVALID_ARG_TYPE' })
  const options = url.urlToHttpOptions(new url.URL('https://a%20b:c%3Ad@[::1]:8443/a?q#h'))
  assert.equal(Object.getPrototypeOf(options), null)
  assert.equal(options.hostname, '::1')
  assert.equal(options.port, 8443)
  assert.equal(options.auth, 'a b:c:d')
  assert.equal(options.path, '/a?q')
  assert.throws(() => url.urlToHttpOptions(null), { code: 'ERR_INVALID_ARG_TYPE' })
  return 'ok'
}

async function checkObjectUrl(require) {
  const assert = require('node:assert/strict')
  const { URL } = require('node:url')
  const { Blob, resolveObjectURL } = require('node:buffer')
  const key = URL.createObjectURL(new Blob(['text']))
  assert.match(key, /^blob:nodedata:/)
  const copy = resolveObjectURL(key)
  assert.equal(URL.revokeObjectURL(key), undefined)
  assert.equal(resolveObjectURL(key), undefined)
  assert.equal(await copy.text(), 'text')
  assert.throws(() => URL.createObjectURL({}), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => URL.revokeObjectURL(), { code: 'ERR_MISSING_ARGS' })
  return 'ok'
}

const inspectKey = '[Symbol.for("nodejs.util.inspect.custom")]'
const members = (owner, names) => names.map(name => owner + '.prototype.' + name)

function urlCases() {
  return [
    review('object-url', 'node:url', checkObjectUrl, {
      call: ['URL.createObjectURL', 'URL.revokeObjectURL', 'node:buffer.resolveObjectURL'],
    }),
    review('legacy-url', 'node:url', checkLegacyUrl, {
      constructor: ['Url'],
      call: ['parse', 'format', 'resolve', 'resolveObject',
        ...members('Url', ['parse', 'format', 'resolve', 'resolveObject', 'parseHost'])],
    }),
    review('url', 'node:url', checkUrl, {
      constructor: ['URL'], getter: members('URL', ['origin', 'searchParams']),
      setter: members('URL', ['protocol', 'username', 'password', 'host', 'hostname', 'port', 'pathname', 'search', 'hash', 'href']),
      call: ['URL.parse', 'URL.canParse', 'URL.prototype.toString', 'URL.prototype.toJSON', 'URL.prototype' + inspectKey],
      value: ['URL.prototype[Symbol.toStringTag]'],
    }),
    review('url-query', 'node:url', checkParams, {
      constructor: ['URLSearchParams'], getter: ['URLSearchParams.prototype.size'],
      call: [...members('URLSearchParams', ['get', 'getAll', 'set', 'append', 'has', 'delete', 'sort', 'toString',
        'keys', 'values', 'entries', 'forEach']), 'URLSearchParams.prototype' + inspectKey, 'URLSearchParams.prototype[Symbol.iterator]'],
      value: ['URLSearchParams.prototype[Symbol.toStringTag]'],
    }),
    review('url-pattern', 'node:url', checkPattern, {
      constructor: ['URLPattern'], call: members('URLPattern', ['test', 'exec']),
      getter: members('URLPattern', ['protocol', 'username', 'password', 'hostname', 'port', 'pathname', 'search', 'hash', 'hasRegExpGroups']),
      value: ['URLPattern.prototype[Symbol.toStringTag]'],
    }),
    review('url-conversions', 'node:url', checkConversions, {
      call: ['domainToASCII', 'domainToUnicode', 'pathToFileURL', 'fileURLToPath', 'fileURLToPathBuffer', 'urlToHttpOptions'],
    }),
  ]
}

// 每个拼写都独立读写。用 DataView 和明确的字节序列复核底层数据，避免读写错误相互抵消。
export function checkNumbers(require, suffixes, { Buffer } = require('node:buffer')) {
  const assert = require('node:assert/strict')
  for (const suffix of suffixes) {
    const data = Buffer.alloc(10, 0x55)
    const expected = new Uint8Array(10).fill(0x55)
    const view = new DataView(expected.buffer)
    const little = suffix.endsWith('LE')
    const read = 'read' + suffix
    const write = 'write' + suffix
    const signed = suffix.startsWith('Int') || suffix.startsWith('BigInt')
    const wide = suffix.startsWith('Big')
    const floating = /^(Float|Double)/.test(suffix)
    const variable = /^(UInt|Uint|Int)(BE|LE)$/.test(suffix)
    const widths = variable ? [1, 2, 3, 4, 5, 6] : [floating ? (suffix.startsWith('Float') ? 4 : 8) : Number(suffix.match(/\d+/)[0]) / 8]
    for (const width of widths) {
      let value
      if (wide) {
        value = signed ? -0x123456789abcdefn : 0xfe0123456789abcdn
        view[signed ? 'setBigInt64' : 'setBigUint64'](1, value, little)
      } else if (floating) {
        value = -12.25
        view['setFloat' + (width * 8)](1, value, little)
      } else {
        value = signed ? -42 : 2 ** (width * 8) - 42
        expected.fill(0xff, 1, width + 1)
        expected[little ? 1 : width] = 0xd6
      }
      const args = variable ? [1, width] : [1]
      assert.equal(data[write](value, ...args), 1 + width)
      assert.deepEqual([...data], [...expected])
      assert.equal(data[read](...args), value)
      if (floating) {
        data[write](-0, ...args)
        assert.ok(Object.is(data[read](...args), -0))
      }
      const before = [...data]
      const invalid = { code: 'ERR_INVALID_ARG_TYPE', message: 'The "offset" argument must be of type number. Received null' }
      assert.throws(() => data[read](null, width), invalid)
      assert.throws(() => data[write](value, null, width), invalid)
      assert.throws(() => data[read](10, width), { code: 'ERR_OUT_OF_RANGE' })
      assert.throws(() => data[write](value, 10, width), { code: 'ERR_OUT_OF_RANGE' })
      if (wide) {
        const range = signed ? '>= -(2n ** 63n) and < 2n ** 63n' : '>= 0n and < 2n ** 64n'
        assert.throws(() => data[write](2n ** 64n, -1), {
          code: 'ERR_OUT_OF_RANGE',
          message: 'The value of "value" is out of range. It must be ' + range + '. Received 18_446_744_073_709_551_616n',
        })
        assert.throws(() => data[write](1), TypeError)
      } else if (!floating) {
        assert.throws(() => data[write](2 ** (8 * width), ...args), { code: 'ERR_OUT_OF_RANGE' })
      }
      assert.deepEqual([...data], before)
    }
  }
  return 'ok'
}

export function checkEncodings(require, samples, { Buffer } = require('node:buffer')) {
  const assert = require('node:assert/strict')
  const invalid = { code: 'ERR_OUT_OF_RANGE', message: 'Index out of range' }
  for (const [name, text, bytes] of samples) {
    const data = Buffer.alloc(8)
    const write = name + 'Write'
    const slice = name + 'Slice'
    assert.equal(data[write](text, 1, 6), bytes.length)
    assert.deepEqual([...data.subarray(1, 1 + bytes.length)], bytes)
    assert.equal(data[slice](1, 1 + bytes.length), text)
    assert.equal(data[slice](9, 8), '')
    assert.throws(() => data[slice](-1, 2), invalid)
    assert.throws(() => data[slice](0, 9), invalid)
    assert.throws(() => data[write](null), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.throws(() => data[write](text, 9), { code: 'ERR_BUFFER_OUT_OF_BOUNDS', message: '"offset" is outside of buffer bounds' })
    if (['ascii', 'latin1', 'utf8'].includes(name)) {
      assert.throws(() => data[write](text, 1, 8), { code: 'ERR_BUFFER_OUT_OF_BOUNDS', message: '"length" is outside of buffer bounds' })
    } else {
      assert.equal(data[write](text, 1, 8), bytes.length)
      assert.throws(() => data[write](text, 1, -1), invalid)
    }
  }
  return 'ok'
}

export function bufferSamples() {
  const orders = ['LE', 'BE']
  const integers = ['UInt', 'Uint', 'Int'].flatMap(type => [
    type + '8', ...orders.flatMap(order => [type + order, type + '16' + order, type + '32' + order]),
  ])
  const wide = ['BigUInt64', 'BigUint64', 'BigInt64', 'Float', 'Double'].flatMap(type => orders.map(order => type + order))
  const encodings = [
    ['ascii', 'Az', [65, 122]], ['latin1', 'éA', [233, 65]], ['utf8', '雪', [233, 155, 170]],
    ['hex', 'a0b1', [160, 177]], ['ucs2', '雪A', [234, 150, 65, 0]], ['base64', '/w==', [255]], ['base64url', '_w', [255]],
  ]
  return { integers, wide, encodings }
}

function numberCases() {
  const { integers, wide, encodings } = bufferSamples()
  return [
    ...[integers, wide].map((suffixes, i) => review(i ? 'buffer-bigint-float' : 'buffer-integers', 'node:buffer', checkNumbers, {
      call: members('Buffer', suffixes.flatMap(name => ['read' + name, 'write' + name])),
    }, suffixes)),
    review('buffer-encodings', 'node:buffer', checkEncodings, {
      call: members('Buffer', encodings.flatMap(([name]) => [name + 'Slice', name + 'Write'])),
    }, encodings),
  ]
}

function checkAllocations(require) {
  const assert = require('node:assert/strict')
  const api = require('node:buffer')
  const { Buffer, constants } = api
  assert.equal(Buffer.poolSize, 65536)
  assert.equal(constants.MAX_LENGTH, ['arm', 'ia32'].includes(process.arch) ? 0x7fffffff : Number.MAX_SAFE_INTEGER)
  assert.equal(constants.MAX_STRING_LENGTH, 536870888)
  assert.equal(api.kMaxLength, constants.MAX_LENGTH)
  assert.equal(api.kStringMaxLength, constants.MAX_STRING_LENGTH)
  assert.equal(api.INSPECT_MAX_BYTES, 50)
  try {
    api.INSPECT_MAX_BYTES = 1
    assert.equal(Buffer.from('ab').inspect(), '<Buffer 61 ... 1 more byte>')
    assert.throws(() => { api.INSPECT_MAX_BYTES = -1 }, { code: 'ERR_OUT_OF_RANGE' })
  } finally {
    api.INSPECT_MAX_BYTES = 50
  }
  const text = 'A💡'
  const data = Buffer.from(text)
  assert.deepEqual([...data], [65, 240, 159, 146, 161])
  assert.equal(Buffer.byteLength(text), 5)
  assert.equal(Buffer.stringLength(data), 3)
  assert.equal(Buffer.isBuffer(data), true)
  assert.equal(Buffer.isBuffer(new Uint8Array()), false)
  assert.equal(Buffer.isEncoding('base64url'), true)
  assert.equal(Buffer.isEncoding('bad'), false)
  assert.equal(Buffer.alloc(4, 'ab').toString(), 'abab')
  for (const name of ['alloc', 'allocUnsafe', 'allocUnsafeSlow']) {
    const bytes = Buffer[name](8)
    assert.equal(bytes.length, 8)
    assert.equal(Buffer.isBuffer(bytes), true)
    assert.throws(() => Buffer[name](-1), { code: 'ERR_OUT_OF_RANGE' })
    assert.throws(() => Buffer[name]('2'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  const bytes = Uint8Array.of(4, 3, 2, 1)
  const copy = Buffer.copyBytesFrom(new Uint16Array(bytes.buffer), 1, 1)
  bytes.fill(0)
  assert.deepEqual([...copy], [2, 1])
  assert.deepEqual([...Buffer.concat([copy, Uint8Array.of(3)], 4)], [2, 1, 3, 0])
  assert.equal(Buffer.compare(copy, Uint8Array.of(2, 2)), -1)
  for (const name of ['byteLength', 'copyBytesFrom', 'stringLength', 'from', 'compare', 'concat']) {
    assert.throws(() => Buffer[name](null), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  return 'ok'
}

// SlowBuffer 构造器返回 Buffer。显式从对应原型取方法和访问器，避免测试到 Buffer 的同名覆盖方法。
function checkTypedArrays(require, name) {
  const assert = require('node:assert/strict')
  const { Buffer, SlowBuffer } = require('node:buffer')
  const slow = name === 'SlowBuffer'
  const Type = slow ? SlowBuffer : Buffer
  const data = new Type(3)
  const proto = Type.prototype
  assert.equal(Buffer.isBuffer(data), true)
  assert.equal(data instanceof Type, !slow)
  assert.equal(Type.BYTES_PER_ELEMENT, 1)
  assert.equal(proto.BYTES_PER_ELEMENT, 1)
  assert.deepEqual([...Type.from([256, 255])], [0, 255])
  assert.deepEqual([...Type.of(-1, 3)], [255, 3])
  const Species = Type[Symbol.species]
  assert.equal(Species === Type, slow)
  assert.equal(Buffer.isBuffer(new Species(1)), true)
  if (!slow) assert.equal(Species.name, 'FastBuffer')
  assert.equal(Reflect.get(proto, 'buffer', data), data.buffer)
  assert.equal(Reflect.get(proto, 'byteLength', data), 3)
  assert.equal(Reflect.get(proto, 'byteOffset', data), 0)
  assert.equal(Reflect.get(proto, 'length', data), 3)
  assert.equal(Reflect.get(proto, Symbol.toStringTag, data), 'Uint8Array')
  const call = (method, ...args) => Reflect.apply(proto[method], data, args)
  const values = [67, 65, 66]
  assert.equal(call('set', values), undefined)
  assert.deepEqual([...call('entries')], [[0, 67], [1, 65], [2, 66]])
  assert.deepEqual([...call('keys')], [0, 1, 2])
  assert.deepEqual([...call('values')], values)
  assert.deepEqual([...call(Symbol.iterator)], values)
  assert.equal(call('at', -1), 66)
  assert.equal(call('every', x => x > 60), true)
  assert.equal(call('some', x => x === 65), true)
  assert.deepEqual([...call('filter', x => x > 65)], [67, 66])
  assert.equal(call('find', x => x > 65), 67)
  assert.equal(call('findLast', x => x > 65), 66)
  assert.equal(call('findIndex', x => x > 65), 0)
  assert.equal(call('findLastIndex', x => x > 65), 2)
  const visited = []
  call('forEach', x => visited.push(x))
  assert.deepEqual(visited, values)
  assert.equal(call('join', '-'), '67-65-66')
  assert.deepEqual([...call('map', x => x - 1)], [66, 64, 65])
  assert.equal(call('reduce', (s, x) => s + x, ''), '676566')
  assert.equal(call('reduceRight', (s, x) => s + x, ''), '666567')
  assert.deepEqual([...call('toReversed')], [66, 65, 67])
  assert.deepEqual([...call('toSorted')], [65, 66, 67])
  assert.deepEqual([...call('with', -1, 255)], [67, 65, 255])
  assert.deepEqual([...data], values)
  assert.equal(call('toLocaleString'), slow ? '67,65,66' : 'CAB')
  assert.equal(call('toString'), slow ? '67,65,66' : 'CAB')
  assert.equal(call('includes', 65), true)
  assert.equal(call('indexOf', 65), 1)
  assert.equal(call('lastIndexOf', 66), 2)
  const slice = call('slice', 1)
  const view = call('subarray', 1)
  assert.equal(call('fill', 42, 1, 2), data)
  assert.equal(slice[0], slow ? 65 : 42)
  assert.equal(view[0], 42)
  assert.deepEqual([...call('sort')], [42, 66, 67])
  assert.deepEqual([...call('reverse')], [67, 66, 42])
  assert.deepEqual([...call('copyWithin', 1, 0, 2)], [67, 67, 66])
  assert.throws(() => call('with', 3, 0), RangeError)
  assert.throws(() => call('map', null), TypeError)
  assert.throws(() => call('set', [1, 2, 3, 4]), RangeError)
  return 'ok'
}

export function checkBufferOperations(require, { Buffer } = require('node:buffer')) {
  const assert = require('node:assert/strict')
  const data = Buffer.alloc(4)
  assert.equal(data.write('A雪', 0, 4, 'utf8'), 4)
  assert.deepEqual(data.toJSON(), { type: 'Buffer', data: [65, 233, 155, 170] })
  assert.equal(data.inspect(), '<Buffer 41 e9 9b aa>')
  assert.equal(data[Symbol.for('nodejs.util.inspect.custom')](), '<Buffer 41 e9 9b aa>')
  const section = data.subarray(1)
  assert.equal(section.parent, data.buffer)
  assert.equal(section.offset, 1)
  assert.equal(data.compare(section), -1)
  assert.equal(section.equals(Buffer.from('雪')), true)
  assert.equal(data.copy(data, 1, 0, 3), 3)
  assert.deepEqual([...data], [65, 65, 233, 155])
  assert.throws(() => data.write('x', -1), { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => data.copy(null), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => data.equals({}), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => data.compare('a'), { code: 'ERR_INVALID_ARG_TYPE' })
  for (const width of [2, 4, 8]) {
    const method = 'swap' + width * 8
    const bytes = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7])
    assert.equal(bytes[method](), bytes)
    for (let i = 0; i < 8; i++) assert.equal(bytes[i], i ^ (width - 1))
    assert.throws(() => Buffer.alloc(3)[method](), { code: 'ERR_INVALID_BUFFER_SIZE' })
  }
  return 'ok'
}

function checkCodecs(require) {
  const assert = require('node:assert/strict')
  const api = require('node:buffer')
  assert.equal(api.isUtf8(Buffer.from('雪')), true)
  assert.equal(api.isUtf8(Uint8Array.of(0xc0, 0xaf)), false)
  assert.equal(api.isAscii(Uint8Array.of(0, 127)), true)
  assert.equal(api.isAscii(Uint8Array.of(128)), false)
  assert.equal(api.btoa('ÿ?'), '/z8=')
  assert.equal(api.atob('/z8='), 'ÿ?')
  assert.deepEqual([...api.transcode(Buffer.from('雪'), 'utf8', 'utf16le')], [234, 150])
  assert.throws(() => api.btoa('雪'), { name: 'InvalidCharacterError' })
  assert.throws(() => api.atob('%'), { name: 'InvalidCharacterError' })
  for (const name of ['isUtf8', 'isAscii', 'transcode']) {
    assert.throws(() => api[name]('abc'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  return 'ok'
}

export async function checkBytes(require, name, { File, Blob } = require('node:buffer')) {
  const assert = require('node:assert/strict')
  const file = name === 'File'
  const order = []
  const parts = {
    get [Symbol.iterator]() {
      order.push('iterator')
      return function* () {
        yield { toString() { order.push('part'); return 'A\r\n' } }
        yield Uint8Array.of(233)
        yield Uint8Array.of(155, 170)
      }
    },
  }
  const options = {
    get endings() { order.push('endings'); return ['native'] },
    get type() { order.push('type'); return 'TEXT/PLAIN' },
    get lastModified() { order.push('lastModified'); return -0 },
  }
  const filename = { toString() { order.push('name'); return 'test.txt' } }
  const item = file ? new File(parts, filename, options) : new Blob(parts, options)
  assert.deepEqual(order, ['iterator', 'part', 'endings', 'type', ...(file ? ['lastModified', 'name'] : [])])
  if (file) {
    assert.equal(item.name, 'test.txt')
    assert.ok(Object.is(item.lastModified, -0))
    assert.throws(() => new File([]), { code: 'ERR_MISSING_ARGS' })
  }
  assert.equal(item[Symbol.toStringTag], name)
  assert.equal(item.type, 'text/plain')
  assert.equal(item.size, 5)
  assert.equal(await item.slice(-3).text(), '雪')
  assert.equal(await item.text(), 'A\n雪')
  const expected = [65, 10, 233, 155, 170]
  assert.deepEqual([...new Uint8Array(await item.arrayBuffer())], expected)
  assert.deepEqual([...await item.bytes()], expected)
  const bytes = []
  for await (const chunk of item.stream()) bytes.push(...chunk)
  assert.deepEqual(bytes, expected)
  let text = ''
  for await (const chunk of item.textStream()) text += chunk
  assert.equal(text, 'A\n雪')
  const description = item[Symbol.for('nodejs.util.inspect.custom')](2, {})
  assert.ok(description.startsWith(name + ' {'))
  assert.ok(description.includes("type: 'text/plain'"))
  assert.throws(() => item.slice(1n), { code: 'ERR_INVALID_ARG_TYPE', message: 'start is a BigInt and cannot be converted to a number.' })
  assert.throws(() => item.slice(0, Symbol()), { code: 'ERR_INVALID_ARG_TYPE', message: 'end is a Symbol and cannot be converted to a number.' })
  if (!file) {
    assert.throws(() => new Blob([Symbol()], 1), { code: 'ERR_INVALID_ARG_TYPE', message: 'Value[0] is a Symbol and cannot be converted to a string.' })
    assert.throws(() => new Blob([], 1), { code: 'ERR_INVALID_ARG_TYPE', message: 'The "options" argument must be a dictionary. Received type number (1)' })
    assert.throws(() => new Blob([], { endings: 'bad' }), { code: 'ERR_INVALID_ARG_VALUE', message: "The property 'options.endings' is invalid. Received 'bad'" })
  }
  return 'ok'
}

function bufferCases() {
  return [
    review('buffer-allocations', 'node:buffer', checkAllocations, {
      value: ['Buffer.poolSize', 'constants', 'constants.MAX_LENGTH', 'constants.MAX_STRING_LENGTH', 'kMaxLength', 'kStringMaxLength'],
      setter: ['INSPECT_MAX_BYTES'],
      call: ['byteLength', 'copyBytesFrom', 'isBuffer', 'isEncoding', 'stringLength', 'compare', 'concat',
        'alloc', 'allocUnsafe', 'allocUnsafeSlow'].map(key => 'Buffer.' + key),
    }),
    ...['Buffer', 'SlowBuffer'].map(name => review(name.toLowerCase() + '-views', 'node:buffer', checkTypedArrays, {
      constructor: [name],
      getter: [name + '[Symbol.species]', name + '.prototype[Symbol.toStringTag]',
        ...members(name, ['buffer', 'byteLength', 'byteOffset', 'length'])],
      value: [name + '.BYTES_PER_ELEMENT', name + '.prototype.BYTES_PER_ELEMENT'],
      call: [name + '.from', name + '.of', name + '.prototype[Symbol.iterator]',
        ...members(name, ['entries', 'keys', 'values', 'at', 'copyWithin', 'every', 'fill', 'filter', 'find', 'findIndex',
          'findLast', 'findLastIndex', 'forEach', 'includes', 'indexOf', 'join', 'lastIndexOf', 'map', 'reverse', 'reduce',
          'reduceRight', 'set', 'slice', 'some', 'sort', 'subarray', 'toReversed', 'toSorted', 'with', 'toLocaleString', 'toString'])],
    }, name)),
    review('buffer-operations', 'node:buffer', checkBufferOperations, {
      getter: members('Buffer', ['offset', 'parent']),
      call: ['Buffer.prototype' + inspectKey, ...members('Buffer', ['copy', 'compare', 'write', 'equals', 'inspect',
        'toJSON', 'swap16', 'swap32', 'swap64'])],
    }),
    review('buffer-codecs', 'node:buffer', checkCodecs, {
      call: ['transcode', 'isUtf8', 'isAscii', 'btoa', 'atob'],
    }),
    ...['Blob', 'File'].map(name => review('buffer-' + name.toLowerCase(), 'node:buffer', checkBytes, {
      constructor: [name],
      getter: members(name, name === 'File' ? ['type', 'size', 'name', 'lastModified'] : ['type', 'size']),
      value: [name + '.prototype[Symbol.toStringTag]'],
      call: [name + '.prototype' + inspectKey, ...members(name, ['slice', 'arrayBuffer', 'text', 'bytes', 'stream', 'textStream'])],
    }, name)),
  ]
}

export function textReviewCases() {
  const calls = ['resolve', 'normalize', 'isAbsolute', 'join', 'relative', 'toNamespacedPath', 'dirname',
    'basename', 'extname', 'format', 'parse', 'matchesGlob']
  const paths = ['node:path', 'node:path.win32', 'node:path.posix', 'node:path/posix', 'node:path/win32']
  return [
    ...urlCases(),
    ...numberCases(),
    ...bufferCases(),
    ...paths.map(entry => {
      const [module, key] = entry.split('.')
      const qualify = name => key ? key + '.' + name : name
      return review(entry.slice(5).replace('.', '-').replace('/', '-module-'), module, checkPath, {
        call: calls.map(qualify), value: ['sep', 'delimiter', 'win32', 'posix'].map(qualify),
      }, entry, entry.endsWith('win32'), calls)
    }),
    review('querystring', 'node:querystring', checkQuerystring, {
      call: ['escape', 'unescape', 'unescapeBuffer', 'stringify', 'encode', 'parse', 'decode'],
    }),
    review('punycode', 'node:punycode', checkPunycode, {
      call: ['encode', 'decode', 'toASCII', 'toUnicode'], value: ['ucs2'],
    }),
    review('punycode-version', 'node:punycode', checkVersion, { value: ['version'] }),
    review('string-decoder', 'node:string_decoder', checkStringDecoder, {
      constructor: ['StringDecoder'],
      call: ['write', 'end', 'text'].map(name => 'StringDecoder.prototype.' + name),
      getter: ['lastChar', 'lastNeed', 'lastTotal'].map(name => 'StringDecoder.prototype.' + name),
    }),
  ]
}
