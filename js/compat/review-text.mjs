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

function checkVersion(require) {
  const version = require('node:punycode').version
  require('node:assert/strict').match(version, /^\d+\.\d+\.\d+$/)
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
function checkNumbers(require, suffixes) {
  const assert = require('node:assert/strict')
  const { Buffer } = require('node:buffer')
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

function checkEncodings(require, samples) {
  const assert = require('node:assert/strict')
  const { Buffer } = require('node:buffer')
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

function numberCases() {
  const orders = ['LE', 'BE']
  const integers = ['UInt', 'Uint', 'Int'].flatMap(type => [
    type + '8', ...orders.flatMap(order => [type + order, type + '16' + order, type + '32' + order]),
  ])
  const wide = ['BigUInt64', 'BigUint64', 'BigInt64', 'Float', 'Double'].flatMap(type => orders.map(order => type + order))
  const encodings = [
    ['ascii', 'Az', [65, 122]], ['latin1', 'éA', [233, 65]], ['utf8', '雪', [233, 155, 170]],
    ['hex', 'a0b1', [160, 177]], ['ucs2', '雪A', [234, 150, 65, 0]], ['base64', '/w==', [255]], ['base64url', '_w', [255]],
  ]
  return [
    ...[integers, wide].map((suffixes, i) => review(i ? 'buffer-bigint-float' : 'buffer-integers', 'node:buffer', checkNumbers, {
      call: members('Buffer', suffixes.flatMap(name => ['read' + name, 'write' + name])),
    }, suffixes)),
    review('buffer-encodings', 'node:buffer', checkEncodings, {
      call: members('Buffer', encodings.flatMap(([name]) => [name + 'Slice', name + 'Write'])),
    }, encodings),
  ]
}

export function textReviewCases() {
  const calls = ['resolve', 'normalize', 'isAbsolute', 'join', 'relative', 'toNamespacedPath', 'dirname',
    'basename', 'extname', 'format', 'parse', 'matchesGlob']
  const paths = ['node:path', 'node:path.win32', 'node:path.posix', 'node:path/posix', 'node:path/win32']
  return [
    ...urlCases(),
    ...numberCases(),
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
    {
      ...review('punycode-version', 'node:punycode', checkVersion, { value: ['version'] }),
      platformReason: '内置模块和运行库实际加载的 Punycode 版本不同，分别保留其版本值。',
    },
    review('string-decoder', 'node:string_decoder', checkStringDecoder, {
      constructor: ['StringDecoder'],
      call: ['write', 'end', 'text'].map(name => 'StringDecoder.prototype.' + name),
      getter: ['lastChar', 'lastNeed', 'lastTotal'].map(name => 'StringDecoder.prototype.' + name),
    }),
  ]
}
