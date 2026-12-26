const assert = require('node:assert/strict')
const vm = require('node:vm')
assert.equal(vm, require('vm'))
assert.equal(vm.Script, (await import('node:vm')).Script)
assert.equal(vm.Script.name, 'Script')
assert.ok(Object.isFrozen(vm.constants))
assert.equal(Object.getPrototypeOf(vm.constants), null)
const source = '40 + 2'
const prepared = new vm.Script(source)
const cached = prepared.createCachedData()
assert.ok(Buffer.isBuffer(cached) && cached.length > 0)
const view = new DataView(cached.buffer, cached.byteOffset, cached.byteLength)
const restored = new vm.Script(source, { cachedData: view })
assert.equal(restored.cachedDataRejected, false)
assert.equal(restored.runInThisContext(), 42)
const generated = new vm.Script('21 * 2', { produceCachedData: true })
assert.equal(generated.cachedDataProduced, true)
assert.ok(Buffer.isBuffer(generated.cachedData))
assert.equal(new vm.Script('21 * 2', { cachedData: Buffer.from(generated.cachedData) }).cachedDataRejected, false)
for (const key of ['DONT_CONTEXTIFY', 'USE_MAIN_CONTEXT_DEFAULT_LOADER']) {
  assert.equal(typeof vm.constants[key], 'symbol')
}

// 编译不执行；运行可以读写当前全局，但看不到调用方的局部变量。
const localOnly = 'local'
globalThis.vmSequence = 4
try {
  const script = vm.createScript('++globalThis.vmSequence; vmSequence * 2\n//# sourceURL=sample.js\n//# sourceMappingURL=sample.js.map')
  assert.ok(script instanceof vm.Script)
  assert.equal(script.sourceURL, 'sample.js')
  assert.equal(script.sourceMapURL, 'sample.js.map')
  assert.equal(globalThis.vmSequence, 4)
  assert.equal(script.runInThisContext(), 10)
  assert.equal(script.runInThisContext(), 12)
  assert.equal(vm.runInThisContext('typeof localOnly'), 'undefined')
  assert.equal(vm.runInThisContext('this'), globalThis)
  assert.equal(vm.runInThisContext(42), 42)
  assert.equal(await vm.runInThisContext('Promise.resolve(42)'), 42)
  assert.throws(() => vm.runInThisContext('throw new RangeError("vm")'), RangeError)
  assert.throws(() => new vm.Script('return 42'), SyntaxError)
  assert.throws(() => new vm.Script('let = ;'), SyntaxError)
  assert.throws(() => new vm.Script('1', { filename: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => script.runInThisContext({ timeout: 0 }), { code: 'ERR_OUT_OF_RANGE' })
} finally {
  delete globalThis.vmSequence
}
const base = { value: 3 }
const active = { value: 4 }
const sum = vm.compileFunction('value += n; return this.offset + value', ['n'], { contextExtensions: [base, active] })
assert.equal(sum.call({ offset: 2 }, 5), 11)
assert.equal(active.value, 9)
assert.equal(base.value, 3)
assert.equal(sum.name, '')
assert.equal(sum.length, 1)
assert.equal(vm.compileFunction('return arguments[0] + 2')(3), 5)
assert.throws(() => vm.compileFunction(1), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => vm.compileFunction('return 1', [5]), { code: 'ERR_INVALID_ARG_TYPE' })

// 非缓存数据只触发源码回退。选项各读一次，Script 和 compileFunction 的读取顺序不同。
for (const script of [true, false]) {
  const fields = []
  const options = new Proxy({ cachedData: new DataView(new ArrayBuffer(8)) }, {
    get(target, key) {
      if (typeof key === 'string') fields.push(key)
      return target[key]
    },
  })
  const compile = config => script
    ? new vm.Script('4400 + 29', config)
    : vm.compileFunction('return 4400 + x', ['x'], config)
  const compiled = compile(options)
  assert.deepEqual(fields, script
    ? ['filename', 'lineOffset', 'columnOffset', 'cachedData', 'produceCachedData', 'importModuleDynamically']
    : ['filename', 'columnOffset', 'lineOffset', 'cachedData', 'produceCachedData', 'parsingContext',
      'contextExtensions', 'importModuleDynamically'])
  assert.equal(compiled.cachedDataRejected, true)
  assert.equal(script ? compiled.runInThisContext() : compiled(29), 4429)
  assert.equal(Object.hasOwn(compiled, 'cachedDataProduced'), false)
  assert.equal(Object.hasOwn(compiled, 'cachedData'), false)
  assert.throws(() => compile({ cachedData: new ArrayBuffer(0), produceCachedData: 1 }), {
    code: 'ERR_INVALID_ARG_TYPE', message: /options\.cachedData/,
  })
  assert.throws(() => compile({ produceCachedData: 1 }), {
    code: 'ERR_INVALID_ARG_TYPE', message: /options\.produceCachedData/,
  })
  assert.throws(() => compile({ importModuleDynamically: 42 }), {
    code: 'ERR_INVALID_ARG_TYPE', message: /options\.importModuleDynamically/,
  })

  // 请求生成缓存不妨碍编译和执行。只有引擎实际返回缓存时才可声明生成成功。
  const requested = compile({ produceCachedData: true })
  assert.equal(script ? requested.runInThisContext() : requested(29), 4429)
  if (requested.cachedDataProduced) {
    assert.ok(Buffer.isBuffer(requested.cachedData) && requested.cachedData.length > 0)
  } else {
    assert.equal(requested.cachedDataProduced, undefined)
    assert.equal(Object.hasOwn(requested, 'cachedData'), false)
  }
}
assert.equal(new vm.Script({ toString: () => '17', valueOf: () => 9 }).runInThisContext(), 17)
assert.throws(() => vm.createContext({}, { importModuleDynamically: 0 }), {
  code: 'ERR_INVALID_ARG_TYPE', message: /options\.importModuleDynamically/,
})
'ok'
