import { Parser, tokenizer, tokTypes } from 'acorn'
import { inspect } from 'node-inspect-extracted'
import { bindingNames, executeModule, moduleRequirements } from './esm'
import { failure, invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { isNamespace, markNamespace } from './util-types'

function invalidState(expected) {
  throw failure(Error, 'ERR_VM_MODULE_STATUS', 'Module status must be ' + expected)
}

function unavailable(feature) {
  throw failure(Error, 'ERR_METHOD_NOT_IMPLEMENTED', 'The system engine cannot provide ' + feature)
}

function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidArgumentType(name, 'of type object', value)
}

function typed(value, name, type) {
  if (value !== undefined && typeof value !== type) invalidArgumentType(name, 'of type ' + type, value)
}

function integer(value, name, min, max) {
  typed(value, name, 'number')
  if (value === undefined || Number.isInteger(value) && value >= min && value <= max) return
  const expected = Number.isInteger(value) ? '>= ' + min + ' && <= ' + max : 'an integer'
  throw failure(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. It must be ' +
    expected + '. Received ' + inspect(value, { numericSeparator: true }))
}

function keyOf(name, attributes = {}) {
  return JSON.stringify([name, Object.keys(attributes).sort().map(key => [key, attributes[key]])])
}

// 只识别静态 import source 声明。普通的 import source from "x" 中 source 是默认绑定名。
class ModuleParser extends Parser {
  parseImportSpecifiers() {
    if (this.isContextual('source')) {
      const ahead = tokenizer(this.input.slice(this.end), { ecmaVersion: 'latest', sourceType: 'module' })
      const local = ahead.getToken()
      const from = ahead.getToken()
      if (local.type === tokTypes.name && from.type === tokTypes.name && from.value === 'from') {
        this.next()
        const spec = this.parseImportDefaultSpecifier()
        spec.phase = 'source'
        return [spec]
      }
    }
    return super.parseImportSpecifiers()
  }
}

function parseSource(source) {
  const tokens = []
  const program = ModuleParser.parse(source, { ecmaVersion: 'latest', sourceType: 'module', ranges: true, onToken: tokens })
  const { dependencies, asynchronous } = moduleRequirements(source, program)
  const indexes = new Map()
  const requests = []
  const entries = program.body.filter(node => node.source)
  for (const [index, { name, attributes }] of dependencies.entries()) {
    const entry = entries[index]
    const phase = entry.specifiers?.[0]?.phase ?? 'evaluation'
    if (phase === 'source' && attributes) throw new SyntaxError("Unexpected token 'with'")
    const key = (phase === 'source' ? 'source' : '') + keyOf(name, attributes)
    if (indexes.has(key)) continue
    indexes.set(key, requests.length)
    requests.push(Object.freeze({
      __proto__: null, specifier: name, attributes: Object.freeze({ __proto__: null, ...attributes }), phase,
    }))
  }
  return {
    source, program, tokens, asynchronous, indexes,
    requests: Object.freeze(requests), dependencies: Object.freeze(requests.map(item => item.specifier)),
  }
}

// 模块请求按阶段去重，但同一个说明符和属性必须解析到同一模块实例。
function assignLinks(record, links) {
  const requests = record.parsed.requests
  for (let i = 0; i < requests.length; i++) {
    const request = requests[i]
    if (request.phase !== 'source') continue
    const other = record.parsed.indexes.get(keyOf(request.specifier, request.attributes))
    if (other !== undefined && links[i] !== links[other]) {
      const name = 'ModuleCacheKey(' + JSON.stringify(request.specifier) + ')'
      throw failure(TypeError, 'ERR_MODULE_LINK_MISMATCH', "Module request '" + name + "' at index " +
        Math.min(i, other) + ' must be linked to the same module requested at index ' + Math.max(i, other))
    }
  }
  record.links = links
}

const nameOf = node => node.name ?? node.value

function dependency(record, specifier, attributes) {
  return record.links[record.parsed.indexes.get(keyOf(specifier, attributes))]
}

// 链接阶段单独解析导入、重导出和星号导出，绝不执行模块正文或向文件系统查询同名模块。
function bindings(record) {
  const direct = new Map()
  const imports = new Map()
  const local = new Map()
  const checks = []
  const stars = []
  const reference = (item, name) => {
    const { source, attributes } = item
    const attrs = Object.fromEntries((attributes ?? []).map(node => [nameOf(node.key), node.value.value]))
    const target = dependency(record, source.value, attrs)
    if (name === undefined) return target.identity
    const ref = { target, name, specifier: source.value }
    checks.push(ref)
    return ref
  }
  for (const node of record.parsed.program.body) {
    if (node.type !== 'ImportDeclaration') continue
    for (const spec of node.specifiers) {
      const name = spec.type === 'ImportDefaultSpecifier' ? 'default' : spec.imported && nameOf(spec.imported)
      imports.set(spec.local.name, reference(node, name))
    }
  }
  function own(key, name = key) {
    if (!local.has(name)) local.set(name, { get: () => record.read.get(key)() })
    direct.set(key, imports.get(name) ?? local.get(name))
  }
  for (const node of record.parsed.program.body) {
    if (node.type === 'ExportDefaultDeclaration') own('default', node.declaration.id?.name)
    if (node.type === 'ExportAllDeclaration') {
      const all = reference(node)
      if (node.exported) direct.set(nameOf(node.exported), all)
      else stars.push(all.owner)
    }
    if (node.type !== 'ExportNamedDeclaration') continue
    const decl = node.declaration
    if (decl?.id) own(decl.id.name)
    else if (decl) {
      for (const item of decl.declarations) for (const name of bindingNames(item.id)) own(name)
    }
    for (const spec of node.specifiers) {
      const key = nameOf(spec.exported)
      if (node.source) direct.set(key, reference(node, nameOf(spec.local)))
      else own(key, nameOf(spec.local))
    }
  }
  Object.assign(record, { direct, checks, stars, keys: new Set(direct.keys()), read: new Map() })
}

const ambiguous = Symbol('ambiguous')

// 按绑定身份处理菱形依赖。两个星号导出引用同一变量时保留，不同变量同名时不公开该名称。
function resolveExport(record, key, seen = new Map()) {
  if (record.cells) return record.cells.get(key)
  if (!record.keys.has(key)) return
  if (!seen.has(record)) seen.set(record, new Set())
  if (seen.get(record).has(key)) return
  seen.get(record).add(key)
  const direct = record.direct.get(key)
  if (direct) return direct.target ? resolveExport(direct.target, direct.name, seen) : direct
  if (key === 'default') return
  let result
  for (const other of record.stars) {
    const value = resolveExport(other, key, seen)
    if (!value) continue
    if (result && result !== value) return ambiguous
    result = value
  }
  return result
}

function namespace(cells) {
  const keys = [...cells.keys()].sort()
  const target = Object.create(null)
  for (const key of keys) Object.defineProperty(target, key, { enumerable: true, writable: true })
  Object.defineProperty(target, Symbol.toStringTag, { value: 'Module' })
  Object.preventExtensions(target)
  return markNamespace(new Proxy(target, {
    ownKeys: () => [...keys, Symbol.toStringTag],
    get(object, key) {
      return cells.has(key) ? cells.get(key).get() : object[key]
    },
    getOwnPropertyDescriptor(object, key) {
      const result = Reflect.getOwnPropertyDescriptor(object, key)
      if (cells.has(key)) result.value = cells.get(key).get()
      return result
    },
    set() { return false },
    defineProperty(object, key, desc) {
      if (!cells.has(key)) return Reflect.defineProperty(object, key, desc)
      return !desc.configurable && desc.enumerable !== false && desc.writable !== false &&
        !('get' in desc || 'set' in desc) && (!('value' in desc) || Object.is(desc.value, cells.get(key).get()))
    },
  }))
}

// import() 先读取所有可枚举的自有字符串属性，再检查属性值。符号和继承属性不参与本次导入。
function importOptions(options) {
  const isObject = value => value !== null && (typeof value === 'object' || typeof value === 'function')
  if (options !== undefined && !isObject(options)) throw new TypeError('The second argument to import() must be an object')
  const values = options?.with
  if (values !== undefined && !isObject(values)) throw new TypeError("The 'with' option must be an object")
  const attributes = Object.create(null)
  for (const [key, value] of Object.entries(values ?? {})) {
    if (typeof value !== 'string') throw new TypeError('Import attribute value must be a string')
    attributes[key] = value
  }
  return Object.freeze(attributes)
}

// 同步生成器与异步函数都先在导出声明后暂停。函数声明已提升，词法声明仍在暂时性死区。
function prepare(record, lookup) {
  const parsed = record.parsed
  const gate = parsed.asynchronous ? Promise.withResolvers() : null
  const get = (name, attrs) => dependency(record, name, attrs).namespace
  let meta
  const context = {
    __proto__: null,
    get meta() {
      if (!meta) {
        meta = Object.create(null)
        const initialize = record.initialize
        initialize?.(meta, record.owner)
      }
      return meta
    },
    async load(specifier, options) {
      const name = ''.concat(specifier)
      const attributes = importOptions(options)
      const loader = record.loader
      if (!loader) {
        throw failure(TypeError, 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING', 'A dynamic import callback was not specified.')
      }
      const result = await loader(name, record.owner, attributes, 'evaluation')
      if (isNamespace(result)) return result
      const target = lookup(result)
      if (target.status === 'errored') throw target.error
      return target.owner.namespace
    },
    pause: gate?.promise ?? true,
    export(key, read) { record.read.set(key, read) },
    early: get,
    loadSync: get,
    // 此处只创建局部绑定。实际读取已由 ESM 编译器改写到命名空间，不能提前读取环内的词法值。
    initial() {},
    all() {},
    forward() {},
    sourceMap() {},
  }
  const address = record.identifier.replace(/[\r\n\u2028\u2029]/g, encodeURIComponent)
  const task = executeModule(parsed.source, context, false, undefined, !gate, { ...parsed, address })
  if (!gate) task.next()
  record.run = () => {
    if (!gate) return task.next().value
    gate.resolve()
    return task
  }
}

function instantiate(root, lookup) {
  if (root.status !== 'unlinked') invalidState('unlinked')
  if (!root.links) throw failure(Error, 'ERR_VM_MODULE_LINK_FAILURE', 'module is not linked')
  const records = new Set([root])
  for (const record of records) {
    if (!record.links && record.parsed.requests.length) {
      const message = "request for '" + record.parsed.requests[0].specifier +
        "' can not be resolved on module '" + record.identifier + "' that is not linked"
      throw failure(Error, 'ERR_VM_MODULE_LINK_FAILURE', message)
    }
    record.links ??= []
    const source = record.parsed.requests.findIndex(item => item.phase === 'source')
    if (source !== -1) {
      // SourceTextModule 和 SyntheticModule 都没有可供 source 阶段获取的源对象。
      throw failure(SyntaxError, 'ERR_SOURCE_PHASE_NOT_DEFINED',
        "Source phase import object is not defined for module '" + record.links[source].identifier + "'")
    }
    for (const item of record.links) if (item.status === 'unlinked') records.add(item)
    bindings(record)
  }
  let changed
  do {
    changed = false
    for (const record of records) {
      for (const star of record.stars) for (const key of star.keys) {
        if (key !== 'default' && !record.keys.has(key)) {
          record.keys.add(key)
          changed = true
        }
      }
    }
  } while (changed)
  for (const record of records) {
    for (const { target, name, specifier } of record.checks) {
      const cell = resolveExport(target, name)
      if (cell === ambiguous || !cell) {
        throw new SyntaxError("The requested module '" + specifier + "' does not provide an export named '" + name + "'")
      }
    }
  }
  const resolved = new Map()
  for (const record of records) {
    const cells = new Map()
    for (const key of record.keys) {
      const cell = resolveExport(record, key)
      if (cell && cell !== ambiguous) cells.set(key, cell)
    }
    resolved.set(record, cells)
  }
  for (const record of records) prepare(record, lookup)
  for (const [record, cells] of resolved) {
    record.cells = cells
    record.namespace = namespace(cells)
    record.status = 'linked'
  }
}

function errored(record, error) {
  record.status = 'errored'
  record.error = error
  throw error
}

function evaluate(record) {
  if (record.status === 'errored') throw record.error
  if (record.status !== 'linked') return record.pending
  record.status = 'evaluating'
  try {
    const tasks = []
    for (const dependency of record.links) {
      const pending = evaluate(dependency)
      if (pending) tasks.push(pending)
    }
    const result = tasks.length ? Promise.all(tasks).then(record.run) : record.run()
    record.status = 'evaluated'
    if (result) record.pending = result.catch(error => errored(record, error))
    return record.pending
  } catch (error) {
    errored(record, error)
  }
}

// 仅供显式启用的会话安装。每个会话的图节点、缓存与回调只由本会话持有。
export function installVmModules(vm) {
  const records = new WeakMap()
  const cache = new Map()
  const permission = Symbol()
  const prefix = 'AJS-MODULE:' + Math.random().toString(36) + ':'
  let sequence = 0
  let warned = false

  function current(owner, kind = 'Module') {
    const record = records.get(owner)
    if (!record || (kind !== 'Module' && record.kind !== kind)) {
      throw failure(TypeError, 'ERR_INVALID_THIS', 'Value of "this" must be of type ' + kind)
    }
    return record
  }

  function lookup(owner) {
    const result = records.get(owner)
    if (!result) throw failure(Error, 'ERR_VM_MODULE_NOT_MODULE', 'Provided module is not an instance of Module')
    return result
  }

  function begin(owner, kind, options) {
    object(options, 'options')
    const { context, identifier } = options
    if (context !== undefined) {
      if (!context || typeof context !== 'object' || !vm.isContext(context)) {
        invalidArgumentType('options.context', 'an vm.Context', context)
      }
      // 子会话只允许异步数据传递，不能把其模块引用或同步访问器带回当前上下文。
      unavailable('module identity across VM contexts')
    }
    typed(identifier, 'options.identifier', 'string')
    if (!warned) {
      warned = true
      process.emitWarning('VM Modules is an experimental feature and might change at any time', 'ExperimentalWarning')
    }
    const record = { owner, kind, identifier: identifier ?? 'vm:module(' + sequence++ + ')', status: 'unlinked' }
    record.identity = { owner: record, get: () => record.namespace }
    records.set(owner, record)
    return record
  }

  async function link(root, linker) {
    const visited = new Set()
    async function connect(record) {
      if (record.status !== 'unlinked') return
      visited.add(record)
      record.status = 'linking'
      const pending = record.parsed.requests.map(({ specifier, attributes }) =>
        linker(specifier, record.owner, { attributes, assert: attributes }))
      try {
        const values = await Promise.all(pending)
        const links = values.map((value, index) => {
          const target = lookup(value)
          if (target.status === 'errored') {
            const specifier = record.parsed.requests[index].specifier
            const error = failure(Error, 'ERR_VM_MODULE_LINK_FAILURE', "request for '" + specifier + "' resolved to an errored module")
            error.cause = target.error
            throw error
          }
          return target
        })
        assignLinks(record, links)
        await Promise.all(record.links.map(connect))
      } catch (error) {
        errored(record, error)
      }
    }
    await connect(root)
    for (const record of visited) record.status = 'unlinked'
    instantiate(root, lookup)
  }

  class Module {
    constructor(token) {
      if (token !== permission) throw new TypeError('Module is not a constructor')
    }
    get identifier() {
      return current(this).identifier
    }
    get context() {
      current(this)
    }
    get namespace() {
      const record = current(this)
      if (!record.namespace) invalidState('not be unlinked or linking')
      return record.namespace
    }
    get status() {
      return current(this).status
    }
    get error() {
      const record = current(this)
      if (record.status !== 'errored') invalidState('errored')
      return record.error
    }
    async link(linker) {
      const record = current(this)
      if (typeof linker !== 'function') invalidArgumentType('linker', 'of type function', linker)
      if (record.status === 'linked') throw failure(Error, 'ERR_VM_MODULE_ALREADY_LINKED', 'Module has already been linked')
      if (record.status !== 'unlinked') invalidState('unlinked')
      await link(record, linker)
    }
    async evaluate(options = {}) {
      const record = current(this)
      object(options, 'options')
      const { timeout, breakOnSigint } = options
      integer(timeout, 'options.timeout', 1, 0xffffffff)
      typed(breakOnSigint, 'options.breakOnSigint', 'boolean')
      if (!['linked', 'evaluated', 'errored'].includes(record.status)) invalidState('one of linked, evaluated, or errored')
      if (timeout !== undefined || breakOnSigint) unavailable('per-module interruption')
      return evaluate(record)
    }
    [inspect.custom](depth, options) {
      const record = current(this)
      if (depth < 0) return '[' + record.kind + ']'
      return record.kind + ' ' + inspect({ status: record.status, identifier: record.identifier, context: undefined }, options)
    }
  }

  class SyntheticModule extends Module {
    constructor(exportNames, evaluateCallback, options = {}) {
      super(permission)
      if (!Array.isArray(exportNames) || Array.from(exportNames).some(name => typeof name !== 'string')) {
        invalidArgumentType('exportNames', 'an Array of unique strings', exportNames)
      }
      const cells = new Map()
      for (const name of exportNames) {
        if (cells.has(name)) {
          throw failure(TypeError, 'ERR_INVALID_ARG_VALUE', 'The property ' + inspect('exportNames.' + name) +
            ' is duplicated. Received ' + inspect(name))
        }
        const cell = { get: () => cell.value }
        cells.set(name, cell)
      }
      if (typeof evaluateCallback !== 'function') invalidArgumentType('evaluateCallback', 'of type function', evaluateCallback)
      const record = begin(this, 'SyntheticModule', options)
      // Node 的回调接收者与公开实例不同，只提供写入本模块导出的能力。
      const receiver = { setExport: (name, value) => this.setExport(name, value) }
      Object.assign(record, {
        cells, keys: new Set(cells.keys()), links: [], namespace: namespace(cells), status: 'linked',
        run: () => {
          // SyntheticModule 的求值回调是同步步骤，返回的 Promise 不属于模块求值任务。
          evaluateCallback.call(receiver)
        },
      })
    }
    async link() {
      current(this, 'SyntheticModule')
    }
    setExport(name, value) {
      const record = current(this, 'SyntheticModule')
      if (typeof name !== 'string') invalidArgumentType('name', 'of type string', name)
      const cell = record.cells.get(name)
      if (!cell) throw new ReferenceError("Export '" + name + "' is not defined in module")
      cell.value = value
    }
  }

  class SourceTextModule extends Module {
    constructor(sourceText, options = {}) {
      super(permission)
      if (typeof sourceText !== 'string') invalidArgumentType('sourceText', 'of type string', sourceText)
      object(options, 'options')
      const { lineOffset, columnOffset, cachedData, initializeImportMeta, importModuleDynamically } = options
      integer(lineOffset, 'options.lineOffset', -2147483648, 2147483647)
      integer(columnOffset, 'options.columnOffset', -2147483648, 2147483647)
      typed(initializeImportMeta, 'options.initializeImportMeta', 'function')
      typed(importModuleDynamically, 'options.importModuleDynamically', 'function')
      const record = begin(this, 'SourceTextModule', options)
      record.initialize = initializeImportMeta
      record.loader = importModuleDynamically
      if (cachedData === undefined) record.parsed = parseSource(sourceText)
      else {
        if (!ArrayBuffer.isView(cachedData)) {
          invalidArgumentType('options.cachedData', 'an instance of Buffer, TypedArray, or DataView', cachedData)
        }
        const bytes = Buffer.from(cachedData.buffer, cachedData.byteOffset, cachedData.byteLength)
        const parsed = cache.get(bytes.toString('latin1'))
        if (parsed?.source !== sourceText) {
          throw failure(Error, 'ERR_VM_MODULE_CACHED_DATA_REJECTED', 'cachedData buffer was rejected')
        }
        record.parsed = parsed
      }
    }
    get status() {
      return current(this, 'SourceTextModule').status
    }
    get error() {
      current(this, 'SourceTextModule')
      return super.error
    }
    get dependencySpecifiers() {
      return current(this, 'SourceTextModule').parsed.dependencies
    }
    get moduleRequests() {
      return current(this, 'SourceTextModule').parsed.requests
    }
    linkRequests(modules) {
      const record = current(this, 'SourceTextModule')
      if (record.status !== 'unlinked') invalidState('unlinked')
      if (!Array.isArray(modules)) invalidArgumentType('modules', 'an instance of Array', modules)
      const count = record.parsed.requests.length
      if (modules.length !== count) {
        throw failure(TypeError, 'ERR_MODULE_LINK_MISMATCH', 'Expected ' + count + ' modules, got ' + modules.length)
      }
      assignLinks(record, Array.from(modules, lookup))
    }
    instantiate() {
      instantiate(current(this, 'SourceTextModule'), lookup)
    }
    hasAsyncGraph() {
      const record = current(this, 'SourceTextModule')
      if (!record.namespace) invalidState('instantiated')
      const members = new Set([record])
      for (const item of members) {
        if (item.parsed?.asynchronous) return true
        for (const child of item.links) members.add(child)
      }
      return false
    }
    hasTopLevelAwait() {
      return current(this, 'SourceTextModule').parsed.asynchronous
    }
    createCachedData() {
      const record = current(this, 'SourceTextModule')
      if (record.namespace && ['evaluating', 'evaluated', 'errored'].includes(record.status)) {
        throw failure(Error, 'ERR_VM_MODULE_CANNOT_CREATE_CACHED_DATA',
          'Cached data cannot be created for a module which has been evaluated')
      }
      // AndroidX 不导出 V8 编译缓存。只复用同一会话、同一源码的解析结果，不缓存模块状态和用户绑定。
      const parsed = record.parsed
      if (!parsed.key) {
        parsed.key = prefix + cache.size
        cache.set(parsed.key, parsed)
      }
      return Buffer.from(parsed.key)
    }
  }
  const types = { Module, SourceTextModule, SyntheticModule }
  constructorNames(types)
  Object.assign(vm, types)
  return vm
}
