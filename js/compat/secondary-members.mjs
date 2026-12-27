// 文档中的实例成员不等同于模块导出。将实际接收者单独交给声明表，主反射清单保持不变。
const fields = names => names.split(' ')
const paths = (prefix, names, type) => Object.fromEntries(names.map(name => [prefix + name, type]))
const urlFields = fields('auth hash host hostname href path pathname port protocol query search slashes')
const traceFields = fields('categories enabled enable disable')
const lineFields = fields('line terminal cursor')
const lineCalls = [
  ...fields('close getCursorPos getPrompt pause prompt resume setPrompt write').map(name => '.' + name),
  '[Symbol.asyncIterator]', '[Symbol.dispose]',
]

export const secondaryDeclarations = {
  'behavior/secondary-global-wasm': { 'global.WebAssembly': 'value' },
  'behavior/secondary-global-buffer-reverse': { 'global.Buffer.prototype.reverse': 'call' },
  'behavior/secondary-url-record': paths('node:url.Url.prototype.', urlFields, 'value'),
  'behavior/secondary-readline': paths('node:readline.Interface.prototype.', lineFields, 'value'),
  'behavior/secondary-readline-promises': {
    ...paths('node:readline/promises.Interface.prototype.', lineFields, 'value'),
    'node:readline.promises.Interface': 'constructor',
    'node:readline.promises.Readline': 'constructor',
    'node:readline.promises.createInterface': 'call',
  },
  'behavior/secondary-tracing': {
    'node:trace_events.Tracing.prototype.categories': 'getter',
    'node:trace_events.Tracing.prototype.enabled': 'getter',
    'node:trace_events.Tracing.prototype.enable': 'call',
    'node:trace_events.Tracing.prototype.disable': 'call',
  },
  'behavior/secondary-compile-cache': { 'node:module.constants.compileCacheStatus': 'value' },
  'behavior/secondary-vm-constants': {
    'node:vm.constants.DONT_CONTEXTIFY': 'value',
    'node:vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER': 'value',
  },
}

function urlRecord(require) {
  const assert = require('node:assert/strict')
  const url = require('node:url')
  const parsed = url.parse('https://user%40alice:test@EXAMPLE.test:0081/a b?q=a&q=b#two', true)
  const expected = {
    protocol: 'https:', slashes: true, auth: 'user@alice:test',
    host: 'example.test:0081', hostname: 'example.test', port: '0081',
    pathname: '/a%20b', path: '/a%20b?q=a&q=b', hash: '#two', search: '?q=a&q=b',
    query: { __proto__: null, q: ['a', 'b'] },
    href: 'https://user%40alice:test@example.test:0081/a%20b?q=a&q=b#two',
  }
  assert.ok(parsed instanceof url.Url)
  for (const [name, value] of Object.entries(expected)) {
    assert.equal(Object.hasOwn(url, name), false)
    assert.equal(Object.hasOwn(parsed, name), true)
    assert.deepEqual(parsed[name], value)
  }
  assert.equal(url.format(parsed), expected.href)
  const relative = url.parse('/item?x=1')
  assert.equal(relative.query, 'x=1')
  assert.equal(relative.host, null)
  assert.equal(relative.slashes, null)
  const address = url.parse('//[::1]:443/p', false, true)
  assert.equal(address.host, '[::1]:443')
  assert.equal(address.hostname, '::1')
  return 'ok'
}

async function lineEditor(require, promises) {
  const assert = require('node:assert/strict')
  const readline = require('node:readline')
  const { PassThrough } = require('node:stream')
  assert.equal(Object.hasOwn(readline, 'InterfaceConstructor'), false)
  const api = promises ? readline.promises : readline
  const input = new PassThrough()
  const output = new PassThrough()
  output.columns = 80
  let text = ''
  output.on('data', bytes => { text += bytes.toString() })
  const reader = new api.Interface({ input, output, terminal: true })
  let closed = 0
  reader.on('close', () => { closed++ })
  try {
    for (const [key, value] of Object.entries({ line: '', cursor: 0, terminal: true })) {
      assert.deepEqual(Object.getOwnPropertyDescriptor(reader, key), {
        value, writable: true, enumerable: true, configurable: true,
      })
    }
    reader.setPrompt('> ')
    assert.equal(reader.getPrompt(), '> ')
    reader.prompt()
    assert.ok(text.includes('> '))
    assert.equal(reader.pause(), reader)
    assert.equal(reader.resume(), reader)
    reader.write('abc')
    reader.write(null, { name: 'left' })
    reader.write('X')
    assert.equal(reader.cursor, 3)
    assert.equal(reader.line, 'abXc')
    assert.deepEqual(reader.getCursorPos(), { cols: 5, rows: 0 })
    const iterator = reader[Symbol.asyncIterator]()
    const next = iterator.next()
    reader.write(null, { name: 'return' })
    assert.equal((await next).value, 'abXc')
    assert.equal(reader.cursor, 0)
    assert.equal(reader.line, '')
    reader[Symbol.dispose]()
    assert.equal(closed, 1)
    assert.equal((await iterator.next()).done, true)
  } finally {
    reader.close()
  }
  assert.equal(closed, 1)
  const plain = api.createInterface({ input: new PassThrough(), output, terminal: false })
  try {
    assert.ok(plain instanceof api.Interface)
    assert.equal(plain.terminal, false)
    assert.equal(plain.line, '')
    assert.equal(Object.hasOwn(plain, 'cursor'), false)
  } finally {
    plain.close()
  }
  if (promises) {
    assert.equal(api, require('node:readline/promises'))
    const control = new api.Readline(output)
    text = ''
    control.cursorTo(3).clearLine(1)
    assert.equal(text, '')
    await control.commit()
    assert.equal(text, '\x1b[4G\x1b[0K')
  }
  return 'ok'
}

function tracing(require) {
  const assert = require('node:assert/strict')
  const trace = require('node:trace_events')
  const previous = trace.getEnabledCategories()
  const categories = ['secondary.local.one', 'secondary.local.two']
  const instance = trace.createTracing({ categories })
  for (const key of ['categories', 'enabled', 'enable', 'disable']) assert.equal(Object.hasOwn(trace, key), false)
  assert.equal(instance.enabled, false)
  assert.equal(instance.categories, categories.join(','))
  try {
    assert.equal(instance.enable(), undefined)
    instance.enable()
    assert.equal(instance.enabled, true)
    for (const name of categories) assert.ok(trace.getEnabledCategories().split(',').includes(name))
  } finally {
    instance.disable()
  }
  assert.equal(instance.disable(), undefined)
  assert.equal(instance.enabled, false)
  assert.equal(trace.getEnabledCategories(), previous)
  return 'ok'
}

function cacheStatuses(require) {
  const assert = require('node:assert/strict')
  const api = require('node:module')
  const { compileCacheStatus } = api.constants
  assert.equal(compileCacheStatus, api.Module.constants.compileCacheStatus)
  assert.equal(Object.getPrototypeOf(compileCacheStatus), null)
  assert.equal(Object.isFrozen(compileCacheStatus), true)
  assert.deepEqual({ ...compileCacheStatus }, { FAILED: 0, ENABLED: 1, ALREADY_ENABLED: 2, DISABLED: 3 })
  return 'ok'
}

function vmConstants(require) {
  const assert = require('node:assert/strict')
  const vm = require('node:vm')
  assert.equal(Object.getPrototypeOf(vm.constants), null)
  assert.equal(Object.isFrozen(vm.constants), true)
  const { DONT_CONTEXTIFY, USE_MAIN_CONTEXT_DEFAULT_LOADER } = vm.constants
  assert.notEqual(DONT_CONTEXTIFY, USE_MAIN_CONTEXT_DEFAULT_LOADER)
  for (const value of [DONT_CONTEXTIFY, USE_MAIN_CONTEXT_DEFAULT_LOADER]) {
    assert.equal(typeof value, 'symbol')
    assert.equal(Symbol.keyFor(value), undefined)
  }
  assert.equal(DONT_CONTEXTIFY.description, 'vm_context_no_contextify')
  assert.equal(USE_MAIN_CONTEXT_DEFAULT_LOADER.description, 'vm_dynamic_import_main_context_default')
  assert.throws(() => new vm.Script('0', { importModuleDynamically: DONT_CONTEXTIFY }), { code: 'ERR_INVALID_ARG_TYPE' })
  return 'ok'
}

function resolverCancellation(require) {
  const assert = require('node:assert/strict')
  const dns = require('node:dns')
  const promises = require('node:dns/promises')
  assert.equal(dns.promises, promises)
  assert.equal(Object.hasOwn(dns.Resolver, 'Resolver'), false)
  assert.equal(Object.hasOwn(promises, 'cancel'), false)
  for (const api of [dns, promises]) {
    const resolver = new api.Resolver()
    assert.ok(resolver instanceof api.Resolver)
    assert.equal(resolver.cancel(), undefined)
    assert.equal(resolver.cancel(), undefined)
  }
  return 'ok'
}

// 全局成员扫描在 Uint8Array.prototype 停止。单独验证 Buffer 继承的原地反转及视图边界。
function reverseBuffer(require) {
  const assert = require('node:assert/strict')
  const bytes = globalThis.Buffer.from([9, 1, 2, 3, 8])
  const view = bytes.subarray(1, 4)
  assert.equal(globalThis.Buffer.prototype.reverse.call(view), view)
  assert.deepEqual([...bytes], [9, 3, 2, 1, 8])
  assert.throws(() => globalThis.Buffer.prototype.reverse.call({}), TypeError)
  return 'ok'
}

// WebAssembly 是全局命名空间。验证内存中的最小模块，不把命名空间登记为可构造类。
function wasmNamespace(require) {
  const assert = require('node:assert/strict')
  const wasm = globalThis.WebAssembly
  assert.equal(typeof wasm, 'object')
  const bytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
  assert.equal(wasm.validate(bytes), true)
  const module = new wasm.Module(bytes)
  assert.deepEqual(wasm.Module.exports(module), [])
  assert.ok(new wasm.Instance(module) instanceof wasm.Instance)
  return 'ok'
}

function sample(name, body, linked = [], verificationTypes = {}, ...args) {
  const id = 'behavior/secondary-' + name
  const verifiedApis = Object.keys(verificationTypes)
  const apis = [...linked, ...Object.keys(secondaryDeclarations[id] ?? {}), ...verifiedApis]
  return {
    id, category: 'behavior', filename: 'secondary/' + name + '.cjs',
    modules: [...new Set(apis.map(path => path.split('.')[0]))], apis, verifiedApis, verificationTypes,
    source: 'return await (' + body.toString() + ')(require, ...' + JSON.stringify(args) + ')',
  }
}

export function secondaryMemberCases() {
  const constructor = 'node:readline.InterfaceConstructor'
  return [
    sample('global-wasm', wasmNamespace),
    sample('global-buffer-reverse', reverseBuffer),
    sample('url-record', urlRecord, urlFields.map(key => 'node:url.' + key), {
      'node:url.parse': 'call', 'node:url.format': 'call',
    }),
    sample('readline', lineEditor, [
      constructor, ...[...lineCalls, '.line', '.cursor'].map(key => constructor + '.prototype' + key),
    ], {
      'node:readline.Interface': 'constructor', 'node:readline.createInterface': 'call',
      ...paths('node:readline.Interface.prototype', lineCalls, 'call'),
    }, false),
    sample('readline-promises', lineEditor, [], {}, true),
    sample('tracing', tracing, traceFields.map(key => 'node:trace_events.' + key), {
      'node:trace_events.createTracing': 'call', 'node:trace_events.getEnabledCategories': 'call',
    }),
    sample('compile-cache', cacheStatuses),
    sample('vm-constants', vmConstants),
    sample('resolver-cancel', resolverCancellation, ['node:dns.Resolver.Resolver', 'node:dns/promises.cancel'], {
      'node:dns.Resolver': 'constructor', 'node:dns.Resolver.prototype.cancel': 'call',
      'node:dns/promises.Resolver': 'constructor', 'node:dns/promises.Resolver.prototype.cancel': 'call',
    }),
  ]
}
