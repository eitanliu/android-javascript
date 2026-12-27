const assert = require('node:assert/strict')
assert.equal(require('koss:node/assert').strict, assert)
assert.throws(() => assert.deepStrictEqual([1], ['1']), /equal/)
const path = require('node:path')
assert.equal(path.resolve('lib', '..', 'app'), '/app')
assert.equal(path.win32.join('C:\\lib', 'a.js'), 'C:\\lib\\a.js')
assert.equal(require('path/posix'), path)
assert.equal(path.parse('/abc/.hidden').ext, '')
const query = require('querystring')
assert.deepEqual(query.parse('a=1&a=2').a, ['1', '2'])
assert.equal(query.stringify({ city: '杭州' }), 'city=%E6%9D%AD%E5%B7%9E')
const url = require('url')
assert.equal(url.resolve('https://example.org/foo/bar', '../a'), 'https://example.org/a')
assert.equal(url.fileURLToPath(url.pathToFileURL('/lib/a b#1')), '/lib/a b#1')
assert.equal(url.parse('http://example.org/path?q=1', true).query.q, '1')
const util = require('node:util')
assert.equal(util.format('%s:%d', 'n', 42), 'n:42')
assert.equal(util.types.isString('a'), true)
// 已依赖的本地别名仍能直接调用，但不得扩大可枚举的类型清单和 ESM 具名导出。
const typeNamespace = await import('node:util/types')
for (const [name, value] of [
  ['isArray', []], ['isBoolean', false], ['isNull', null], ['isNullOrUndefined', undefined],
  ['isNumber', 0], ['isString', 'x'], ['isSymbol', Symbol('x')], ['isUndefined', undefined],
  ['isObject', {}], ['isError', new Error()], ['isFunction', () => {}], ['isPrimitive', true],
  ['isBuffer', Buffer.from('bytes')],
]) {
  assert.equal(util.types[name](value), true, name)
  assert.equal(Object.prototype.propertyIsEnumerable.call(util.types, name), false)
  assert.equal(name in typeNamespace, false)
}
assert.equal(util.types.isDate(new Date()), true)
assert.equal(util.stripVTControlCharacters('\x1b[31ma\x1b[0m'), 'a')
assert.equal(await util.promisify(callback => callback(null, 42))(), 42)
assert.equal(require('console'), console)
assert.equal(require('constants').O_RDONLY, 0)
assert.equal(Buffer.concat([Buffer.from([0]), Buffer.from([255])]).toString('hex'), '00ff')
const buffer = require('node:buffer')
assert.equal(buffer.atob(buffer.btoa('hello')), 'hello')
assert.ok(buffer.constants.MAX_LENGTH > 0)
const Decoder = require('string_decoder').StringDecoder
const decoder = new Decoder('utf8')
const bytes = Buffer.from('好')
assert.equal(decoder.write(bytes.slice(0, 1)) + decoder.end(bytes.slice(1)), '好')
'ok'
