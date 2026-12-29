import { vmModulesFlag } from './protocol.mjs'

// 公开参数数组不能启用模块。Worker 按启动参数选择，显式清空参数时不再继承。
async function activation(require, enabled, flag) {
  const assert = require('node:assert/strict')
  const { Worker } = require('node:worker_threads')
  const { once } = require('node:events')
  assert.equal(process.execArgv.includes(flag), enabled)
  const saved = process.execArgv.slice()
  try {
    if (enabled) process.execArgv.splice(process.execArgv.indexOf(flag), 1)
    else process.execArgv.push(flag)
    const vm = require('node:vm')
    const esm = await import('node:vm')
    assert.equal(esm.default, vm)
    for (const key of ['Module', 'SyntheticModule', 'SourceTextModule']) {
      assert.equal(Object.hasOwn(vm, key), enabled)
      assert.equal(Object.hasOwn(esm, key), enabled)
      if (enabled) assert.equal(esm[key], vm[key])
    }
    for (const options of [{}, { execArgv: [] }]) {
      const worker = new Worker("require('node:worker_threads').parentPort.postMessage(typeof require('node:vm').Module)", {
        eval: true, ...options,
      })
      const exit = once(worker, 'exit')
      assert.deepEqual(await once(worker, 'message'), [enabled && !options.execArgv ? 'function' : 'undefined'])
      assert.deepEqual(await exit, [0])
    }
    return 'ok'
  } finally {
    process.execArgv.splice(0, process.execArgv.length, ...saved)
  }
}

// 仅使用本次脚本内存里的模块。标识符不会交给项目加载器，测试不读取任何文件或网络。
async function synthetic(require) {
  const assert = require('node:assert/strict')
  const { Module, SyntheticModule, SourceTextModule } = require('node:vm')
  assert.throws(() => new Module(), TypeError)
  assert.equal(Object.getPrototypeOf(SyntheticModule), Module)
  assert.equal(Object.getPrototypeOf(SourceTextModule.prototype), Module.prototype)
  assert.throws(() => new SyntheticModule(['x', 'x'], () => {}), { code: 'ERR_INVALID_ARG_VALUE' })
  let calls = 0
  const source = new SyntheticModule(['x'], function () {
    assert.notEqual(this, source)
    calls++
    this.setExport('x', 3)
  }, { identifier: 'memory:synthetic' })
  assert.ok(source instanceof Module)
  assert.equal(source.identifier, 'memory:synthetic')
  assert.equal(source.context, undefined)
  assert.equal(source.status, 'linked')
  assert.equal(source.namespace.x, undefined)
  assert.throws(() => source.error, { code: 'ERR_VM_MODULE_STATUS' })
  source.setExport('x', 1)
  assert.equal(source.namespace.x, 1)
  assert.throws(() => source.setExport('missing', 0), ReferenceError)
  assert.equal(await source.link(() => assert.fail('no imports')), undefined)
  const main = new SourceTextModule('import { x } from "lib"; export const read = () => x')
  await main.link(() => source)
  await main.evaluate()
  await source.evaluate()
  assert.equal(calls, 1)
  assert.equal(main.namespace.read(), 3)
  source.setExport('x', 4)
  assert.equal(main.namespace.read(), 4)
  return 'ok'
}

async function linker(require) {
  const assert = require('node:assert/strict')
  const { SourceTextModule } = require('node:vm')
  const dep = new SourceTextModule('export let count = 1; export function add() { count++ }')
  const root = new SourceTextModule('import { count } from "lib"; export { add } from "lib"; export const read = () => count',
    { identifier: 'memory:main' })
  assert.equal(root.identifier, 'memory:main')
  assert.equal(root.context, undefined)
  assert.equal(root.status, 'unlinked')
  assert.throws(() => root.namespace, { code: 'ERR_VM_MODULE_STATUS' })
  let called = 0
  const pending = root.link(async (specifier, owner, info) => {
    called++
    assert.equal(owner, root)
    assert.equal(owner.status, 'linking')
    assert.equal(specifier, 'lib')
    assert.equal(info.attributes, info.assert)
    assert.equal(Object.getPrototypeOf(info.attributes), null)
    return dep
  })
  assert.equal(root.status, 'linking')
  assert.equal(await pending, undefined)
  assert.equal(root.status, 'linked')
  assert.equal(called, 1)
  assert.equal(typeof root.namespace.add, 'function')
  assert.throws(() => root.namespace.read, ReferenceError)
  assert.deepEqual(Reflect.ownKeys(root.namespace), ['add', 'read', Symbol.toStringTag])
  assert.equal(Object.getPrototypeOf(root.namespace), null)
  assert.equal(Object.isExtensible(root.namespace), false)
  await assert.rejects(root.link(() => dep), { code: 'ERR_VM_MODULE_ALREADY_LINKED' })
  const done = root.evaluate()
  assert.equal(root.namespace.read(), 1)
  assert.equal(await done, undefined)
  root.namespace.add()
  assert.equal(root.namespace.read(), 2)
  assert.equal(Reflect.set(dep.namespace, 'count', 3), false)
  assert.equal(root.status, 'evaluated')
  return 'ok'
}

async function manual(require) {
  const assert = require('node:assert/strict')
  const { SourceTextModule } = require('node:vm')
  const dep = new SourceTextModule('export const value = await Promise.resolve(11)')
  const root = new SourceTextModule('export * from "dep"; import "dep"')
  assert.deepEqual(root.dependencySpecifiers, ['dep'])
  assert.equal(root.dependencySpecifiers, root.dependencySpecifiers)
  assert.equal(root.moduleRequests, root.moduleRequests)
  assert.equal(root.moduleRequests[0].phase, 'evaluation')
  assert.equal(root.hasTopLevelAwait(), false)
  assert.equal(dep.hasTopLevelAwait(), true)
  assert.throws(() => root.hasAsyncGraph(), { code: 'ERR_VM_MODULE_STATUS' })
  assert.throws(() => root.instantiate(), { code: 'ERR_VM_MODULE_LINK_FAILURE' })
  assert.throws(() => root.linkRequests([]), { code: 'ERR_MODULE_LINK_MISMATCH' })
  assert.throws(() => root.linkRequests([{}]), { code: 'ERR_VM_MODULE_NOT_MODULE' })
  dep.linkRequests([])
  assert.equal(root.linkRequests([dep]), undefined)
  assert.equal(root.status, 'unlinked')
  assert.equal(root.instantiate(), undefined)
  assert.equal(dep.status, 'linked')
  assert.equal(root.hasAsyncGraph(), true)
  assert.throws(() => root.namespace.value, ReferenceError)
  await root.evaluate()
  assert.equal(root.namespace.value, 11)
  return 'ok'
}

async function cycle(require) {
  const assert = require('node:assert/strict')
  const { SourceTextModule } = require('node:vm')
  const left = new SourceTextModule('import { result } from "right"; export function answer() { return 42 }; export { result }')
  const right = new SourceTextModule('import { answer } from "left"; export const result = answer()')
  const trace = []
  await left.link((name, owner) => {
    trace.push(name)
    assert.equal(owner, name === 'right' ? left : right)
    return name === 'right' ? right : left
  })
  assert.deepEqual(trace, ['right', 'left'])
  await left.evaluate()
  assert.equal(left.namespace.result, 42)
  assert.equal(right.namespace.result, 42)
  return 'ok'
}

async function metadata(require) {
  const assert = require('node:assert/strict')
  const { SourceTextModule, SyntheticModule } = require('node:vm')
  const value = new SyntheticModule(['default'], function () { this.setExport('default', 42) })
  await value.evaluate()
  const dynamic = new SourceTextModule('export const url=import.meta.url; export const get=()=>import("manual")', {
    identifier: 'memory:entry',
    initializeImportMeta(meta, owner) {
      assert.equal(owner, dynamic)
      assert.equal(Object.getPrototypeOf(meta), null)
      meta.url = owner.identifier
    },
    importModuleDynamically(name, owner, attrs, phase) {
      assert.equal(name, 'manual')
      assert.equal(owner, dynamic)
      assert.equal(Object.getPrototypeOf(attrs), null)
      assert.equal(phase, 'evaluation')
      return value
    },
  })
  await dynamic.link(() => assert.fail('dynamic only'))
  await dynamic.evaluate()
  assert.equal(dynamic.namespace.url, 'memory:entry')
  assert.equal(await dynamic.namespace.get(), value.namespace)
  const noLoader = new SourceTextModule('export const get = () => import("not-provided")')
  await noLoader.link(() => assert.fail('dynamic only'))
  await noLoader.evaluate()
  await assert.rejects(noLoader.namespace.get(), { code: 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING' })
  const item = new SourceTextModule('import "one" with { type: "json" }; import "one";')
  assert.equal(item.moduleRequests.length, 2)
  assert.equal(item.moduleRequests[0].attributes.type, 'json')
  assert.ok(Object.isFrozen(item.moduleRequests[0].attributes))
  assert.ok(Object.isFrozen(item.moduleRequests[0]))
  assert.ok(Object.isFrozen(item.moduleRequests))
  return 'ok'
}

// 动态导入可显式返回真实命名空间，静态链接仍只收模块对象。入参转换必须在回调之前完成。
async function dynamic(require) {
  const assert = require('node:assert/strict')
  const { SourceTextModule } = require('node:vm')
  const target = new SourceTextModule('export const value = 42')
  await target.link(() => assert.fail('unexpected dependency'))
  await target.evaluate()
  const calls = []
  const owner = new SourceTextModule('export const read = (name, options) => import(name, options)', {
    importModuleDynamically(name, parent, attributes, phase) {
      calls.push(name)
      assert.equal(parent, owner)
      assert.equal(phase, 'evaluation')
      assert.equal(Object.getPrototypeOf(attributes), null)
      assert.ok(Object.isFrozen(attributes))
      if (name === 'invalid') return { [Symbol.toStringTag]: 'Module' }
      assert.deepEqual(Object.entries(attributes), [['type', 'json']])
      return target.namespace
    },
  })
  await owner.link(() => assert.fail('unexpected dependency'))
  await owner.evaluate()
  const { read } = owner.namespace
  const attributes = Object.create({ inherited: 1 })
  attributes.type = 'json'
  attributes[Symbol()] = 2
  Object.defineProperty(attributes, 'hidden', { value: 3 })
  const result = await read({ toString: () => 'memory:part' }, { with: attributes })
  assert.equal(result, target.namespace)
  assert.equal(result.value, 42)
  await assert.rejects(read('invalid'), { code: 'ERR_VM_MODULE_NOT_MODULE' })
  const seen = []
  const invalid = {
    get first() {
      seen.push('first')
      return 1
    },
    get second() {
      seen.push('second')
      return 'value'
    },
  }
  for (const [name, options, message] of [
    [Symbol(), null, 'Cannot convert a Symbol value to a string'],
    ['bad', 1, 'The second argument to import() must be an object'],
    ['bad', { with: 'bad' }, "The 'with' option must be an object"],
    ['bad', { with: invalid }, 'Import attribute value must be a string'],
  ]) await assert.rejects(read(name, options), { name: 'TypeError', message })
  assert.deepEqual(seen, ['first', 'second'])
  assert.deepEqual(calls, ['memory:part', 'invalid'])
  const root = new SourceTextModule('import "manual"')
  await assert.rejects(root.link(() => target.namespace), { code: 'ERR_VM_MODULE_NOT_MODULE' })
  return 'ok'
}

async function failures(require) {
  const assert = require('node:assert/strict')
  const { Module, SourceTextModule, SyntheticModule } = require('node:vm')
  const source = new SourceTextModule('export const value = 24')
  await Module.prototype.link.call(source, () => assert.fail('no imports'))
  assert.equal(await Module.prototype.evaluate.call(source), undefined)
  assert.equal(source.namespace.value, 24)
  const a = new SourceTextModule('import "missing"')
  await assert.rejects(a.link(() => ({})), { code: 'ERR_VM_MODULE_NOT_MODULE' })
  assert.equal(a.status, 'errored')
  assert.equal(a.error.code, 'ERR_VM_MODULE_NOT_MODULE')
  const absent = new SourceTextModule('import { absent } from "empty"')
  await assert.rejects(absent.link(() => new SourceTextModule('')), SyntaxError)
  assert.equal(absent.status, 'unlinked')
  const bad = new SourceTextModule('throw new Error("failed")')
  await assert.rejects(bad.evaluate(), { code: 'ERR_VM_MODULE_STATUS' })
  await Module.prototype.link.call(bad, () => {})
  await assert.rejects(Module.prototype.evaluate.call(bad), /failed/)
  assert.equal(bad.status, 'errored')
  await assert.rejects(bad.evaluate(), error => bad.error === error)
  const fail = new Error('callback')
  const module = new SyntheticModule([], () => { throw fail })
  await assert.rejects(module.evaluate(), error => error === fail)
  assert.equal(module.error, fail)
  assert.equal(module.status, 'errored')
  for (const key of ['identifier', 'context', 'status', 'error']) {
    const read = Object.getOwnPropertyDescriptor(Module.prototype, key).get
    assert.equal(read.call(bad), bad[key])
  }
  assert.equal(Object.getOwnPropertyDescriptor(Module.prototype, 'namespace').get.call(bad), bad.namespace)
  return 'ok'
}

async function cache(require) {
  const assert = require('node:assert/strict')
  const { SourceTextModule } = require('node:vm')
  const source = 'export let number=1; export function change(){number++}'
  const first = new SourceTextModule(source)
  const cachedData = first.createCachedData()
  assert.ok(Buffer.isBuffer(cachedData) && cachedData.length > 0)
  const second = new SourceTextModule(source, { cachedData })
  await first.link(() => {})
  await second.link(() => {})
  await first.evaluate()
  await second.evaluate()
  first.namespace.change()
  assert.equal(first.namespace.number, 2)
  assert.equal(second.namespace.number, 1)
  assert.throws(() => second.createCachedData(), { code: 'ERR_VM_MODULE_CANNOT_CREATE_CACHED_DATA' })
  assert.throws(() => new SourceTextModule(source, { cachedData: Buffer.alloc(2) }), { code: 'ERR_VM_MODULE_CACHED_DATA_REJECTED' })
  return 'ok'
}

// 请求列表区分 source 与 evaluation，普通模块不会被当作源阶段对象。
async function phases(require) {
  const assert = require('node:assert/strict')
  const { SourceTextModule } = require('node:vm')
  const root = new SourceTextModule('import source object from "item"; import source from "item"')
  assert.deepEqual(root.dependencySpecifiers, ['item', 'item'])
  assert.deepEqual(root.moduleRequests.map(item => item.phase), ['source', 'evaluation'])
  const module = new SourceTextModule('export default 42')
  const other = new SourceTextModule('export default 42')
  assert.throws(() => root.linkRequests([module, other]), { code: 'ERR_MODULE_LINK_MISMATCH' })
  root.linkRequests([module, module])
  assert.throws(() => root.instantiate(), { name: 'SyntaxError', code: 'ERR_SOURCE_PHASE_NOT_DEFINED' })
  assert.equal(root.status, 'unlinked')
  return 'ok'
}

export function vmModuleCases() {
  function methods(owner, names, type = 'call') {
    return Object.fromEntries(names.split(' ').map(name => ['node:vm.' + owner + '.prototype.' + name, type]))
  }
  const source = { 'node:vm.SourceTextModule': 'constructor' }
  const linked = { ...source, ...methods('SourceTextModule', 'link evaluate'), ...methods('SourceTextModule', 'namespace', 'getter') }
  const cases = [
    [synthetic, {
      ...linked,
      'node:vm.Module': 'error', 'node:vm.SyntheticModule': 'constructor',
      ...methods('SyntheticModule', 'link evaluate setExport'),
      ...methods('SyntheticModule', 'context identifier namespace status', 'getter'),
    }],
    [linker, { ...linked, ...methods('SourceTextModule', 'context identifier status', 'getter') }],
    [manual, {
      ...source, ...methods('SourceTextModule', 'linkRequests instantiate evaluate hasAsyncGraph hasTopLevelAwait'),
      ...methods('SourceTextModule', 'dependencySpecifiers moduleRequests namespace status', 'getter'),
    }],
    [cycle, linked],
    [dynamic, linked],
    [metadata, {
      ...linked, 'node:vm.SyntheticModule': 'constructor',
      ...methods('SourceTextModule', 'identifier moduleRequests', 'getter'),
      ...methods('SyntheticModule', 'evaluate'), ...methods('SyntheticModule', 'namespace', 'getter'),
    }],
    [failures, {
      ...source, 'node:vm.SyntheticModule': 'constructor',
      ...methods('Module', 'link evaluate'),
      ...methods('Module', 'context error identifier namespace status', 'getter'),
      ...methods('SyntheticModule', 'error status', 'getter'), ...methods('SourceTextModule', 'error status', 'getter'),
    }],
    [cache, { ...linked, ...methods('SourceTextModule', 'createCachedData') }],
    [phases, {
      ...source, ...methods('SourceTextModule', 'linkRequests'), ...methods('SourceTextModule', 'instantiate', 'error'),
      ...methods('SourceTextModule', 'dependencySpecifiers moduleRequests status', 'getter'),
    }],
  ]
  const selected = cases.map(([run, vmVerificationTypes]) => {
    const id = 'behavior/vm-modules-' + run.name
    return {
      id, filename: id + '.cjs', category: 'behavior', flags: [vmModulesFlag],
      modules: ['node:vm'], apis: Object.keys(vmVerificationTypes), vmVerificationTypes,
      source: 'return await (' + run.toString() + ')(require)',
    }
  })
  for (const enabled of [false, true]) {
    const id = 'behavior/vm-module-entry-' + (enabled ? 'enabled' : 'default')
    selected.push({
      id, filename: id + '.cjs', category: 'behavior', flags: enabled ? [vmModulesFlag] : [],
      modules: ['node:vm', 'node:worker_threads'], apis: ['node:worker_threads.Worker'],
      source: 'return await (' + activation + ')(require, ' + enabled + ', ' + JSON.stringify(vmModulesFlag) + ')',
    })
  }
  return selected
}
