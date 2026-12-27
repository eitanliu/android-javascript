import { builtinModules, isBuiltin } from 'node:module'
import { runInNewContext } from 'node:vm'
import { inspectGlobalMembers } from './global-members.mjs'

// 只有控制端使用参考 Node 的内置清单。目标缺少整个模块时也必须收到对应的探测。
export function referenceModules() {
  return [...new Set(builtinModules
    .filter(name => !name.replace(/^node:/, '').startsWith('_'))
    .map(name => name.startsWith('node:') ? name : 'node:' + name))].sort()
}

// 函数源码直接交给两端的脚本执行器，不能引用控制端的闭包或依赖。
async function inspectModule(id, bare, globals, members) {
  const apis = Object.create(null)
  const errors = []
  const info = { available: null, cjs: null, esm: null, bare: null, kind: null }
  let runtime
  const knownSymbols = new Map()
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(Symbol))) {
    if (typeof descriptor.value === 'symbol') knownSymbols.set(descriptor.value, '[Symbol.' + name + ']')
  }
  const ignored = new Set(['name', 'length', 'arguments', 'caller', 'prototype'])
  const namespaces = new Set([
    'node:buffer.constants', 'node:crypto.constants', 'node:crypto.subtle', 'node:crypto.webcrypto',
    'node:dns.promises', 'node:fs.constants', 'node:fs.promises', 'node:http2.constants',
    'node:os.constants', 'node:os.constants.dlopen', 'node:os.constants.errno', 'node:os.constants.priority',
    'node:os.constants.signals', 'node:path.posix', 'node:path.win32', 'node:perf_hooks.performance',
    'node:process.features', 'node:process.release', 'node:stream.promises', 'node:timers.promises',
    'node:util.types', 'node:zlib.codes', 'node:zlib.constants',
  ])
  const bindings = new Set([
    'node:async_hooks.AsyncLocalStorage', 'node:events.EventEmitterAsyncResource',
    'node:fs.ReadStream', 'node:fs.WriteStream', 'node:fs.FileReadStream', 'node:fs.FileWriteStream',
    'node:fs.Utf8Stream', 'node:net.BlockList', 'node:net.SocketAddress', 'node:http.WebSocket',
    'node:http.CloseEvent', 'node:http.MessageEvent', 'node:crypto.subtle', 'node:crypto.webcrypto',
    'node:fs.promises', 'node:dns.promises', 'node:stream.promises', 'node:timers.promises',
  ])
  const data = (value, key) => Object.getOwnPropertyDescriptor(value, key)?.value
  const arity = fn => typeof fn === 'function' ? data(fn, 'length') ?? null : null
  function segment(key) {
    if (typeof key === 'symbol') {
      const shared = Symbol.keyFor(key)
      return shared === undefined ? knownSymbols.get(key) : '[Symbol.for(' + JSON.stringify(shared) + ')]'
    }
    if (key.startsWith('_') || key === 'constructor' || /^\d+$/.test(key)) return
    return /^[a-zA-Z$][\w$]*$/.test(key) ? '.' + key : '[' + JSON.stringify(key) + ']'
  }
  function shape(descriptor, depth) {
    const accessor = !Object.hasOwn(descriptor, 'value')
    const value = descriptor.value
    return {
      module: id,
      kind: accessor ? 'accessor' : value === null ? 'null' : typeof value,
      arity: arity(value),
      enumerable: descriptor.enumerable,
      configurable: descriptor.configurable,
      writable: descriptor.writable ?? null,
      getter: typeof descriptor.get === 'function',
      setter: typeof descriptor.set === 'function',
      inherited: depth > 0,
      prototypeDepth: depth,
    }
  }
  function failure(operation, error) {
    const code = error?.code ?? error?.name ?? 'Error'
    if (['ERR_UNKNOWN_BUILTIN_MODULE', 'MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'].includes(code)) return false
    errors.push({ operation, code })
    return null
  }
  // 只展开公开命名空间、函数静态成员和原型链。不读取 getter，不遍历 env、配置值、证书、路径或数组内容。
  function collect(value, prefix, expand) {
    const seen = new Set()
    let depth = 0
    while (value != null && value !== Object.prototype && value !== Function.prototype && !seen.has(value)) {
      seen.add(value)
      for (const key of Reflect.ownKeys(value)) {
        if (typeof value === 'function' && ignored.has(key)) continue
        const suffix = segment(key)
        if (!suffix) continue
        const path = prefix + suffix
        if (Object.hasOwn(apis, path)) continue
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        if (!descriptor) continue
        const item = apis[path] = shape(descriptor, depth)
        if (prefix === id) item.cjs = true
        const field = descriptor.value
        if (Number.isFinite(field) && (prefix === 'node:constants' || prefix.endsWith('.constants') ||
            prefix.startsWith('node:os.constants.') || prefix === 'node:zlib.codes')) {
          item.constant = field
        }
        if (expand && typeof field === 'function') inspectFunction(field, path)
        if (namespaces.has(path) && field && typeof field === 'object') collect(field, path, true)
      }
      value = Object.getPrototypeOf(value)
      depth++
    }
  }
  function inspectFunction(fn, path) {
    collect(fn, path, false)
    const prototype = data(fn, 'prototype')
    if (prototype && typeof prototype === 'object') collect(prototype, path + '.prototype', false)
  }
  if (id === 'global') {
    info.kind = 'global'
    info.available = true
    try {
      const process = require('node:process')
      runtime = { platform: data(process, 'platform'), arch: data(process, 'arch'), version: data(process, 'version') }
    } catch {
      // 没有 process 的目标也可以独立探测全局名称。
    }
    for (const key of globals) {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
      if (descriptor) apis['global.' + key] = shape(descriptor, 0)
    }
    // 复用这次 global 探测，单独保存成员快照，原 apis 与模块统计保持不变。
    runtime = { ...runtime, globalMembers: members(globals) }
  } else {
    let registered
    try {
      registered = data(require('node:module'), 'isBuiltin')
      if (typeof registered === 'function') info.bare = registered(id.slice(5))
    } catch (error) {
      failure('registry', error)
    }
    if (id === 'node:sqlite') {
      // 仅查询注册状态，不加载数据库实现，也不把注册当作行为通过。
      info.registrationOnly = true
      if (typeof registered === 'function') info.available = registered(id)
    } else {
      let cjs
      try {
        cjs = require(id)
        info.cjs = true
      } catch (error) {
        info.cjs = failure('require', error)
      }
      if (info.cjs) {
        info.kind = typeof cjs
        info.arity = arity(cjs)
        if (cjs && ['object', 'function'].includes(typeof cjs)) collect(cjs, id, true)
        if (typeof cjs === 'function') {
          const prototype = data(cjs, 'prototype')
          if (prototype) collect(prototype, id + '.prototype', false)
        }
      }
      let esm
      try {
        esm = await import(id)
        info.esm = true
      } catch (error) {
        info.esm = failure('import', error)
      }
      if (esm) {
        info.esmDefault = Object.hasOwn(esm, 'default')
        const namespace = esm !== cjs && Object.getPrototypeOf(esm) === null &&
          data(esm, Symbol.toStringTag) === 'Module' && Object.isFrozen(esm)
        for (const key of Object.getOwnPropertyNames(esm)) {
          const suffix = segment(key)
          if (!suffix || key === 'default') continue
          const path = id + suffix
          const descriptor = Object.getOwnPropertyDescriptor(esm, key)
          const item = apis[path] ??= { ...shape(descriptor, 0), cjs: false }
          item.esm = true
          // 原生 ESM 暴露数据描述符，部分嵌入式加载器用只读访问器返回已初始化的具名绑定。
          // 仅从模块命名空间读取已核对的公开绑定，绝不调用 CJS 对象、全局或配置的 getter。
          if ((item.kind === 'accessor' && bindings.has(path)) || !item.cjs) {
            let field = descriptor.value
            if (!Object.hasOwn(descriptor, 'value')) {
              if (!namespace || !bindings.has(path) || descriptor.set || !descriptor.enumerable) continue
              try {
                field = esm[key]
              } catch (error) {
                failure('import ' + key, error)
                continue
              }
            }
            item.esmKind = typeof field
            item.esmArity = arity(field)
            if (typeof field === 'function') inspectFunction(field, path)
            if (namespaces.has(path) && field && typeof field === 'object') collect(field, path, true)
          }
        }
      }
      for (const item of Object.values(apis)) {
        if (item.cjs && item.esm === undefined) item.esm = info.esm == null ? null : false
      }
      // 前缀专用模块的裸名可能是同名 npm 包，禁止为探测而运行它。
      if (bare && (info.cjs || info.esm)) {
        try {
          info.sameRequire = require(id.slice(5)) === cjs
        } catch (error) {
          info.sameRequire = failure('bare require', error)
        }
        try {
          info.sameImport = await import(id.slice(5)) === esm
        } catch (error) {
          info.sameImport = failure('bare import', error)
        }
      }
      info.available = info.cjs || info.esm || (info.cjs === false && info.esm === false ? false : null)
    }
  }
  return { id, info, apis, errors, runtime }
}

export function reflectionCases(moduleIds = referenceModules()) {
  // 排除纯语言内建项和运行器包装变量，保留 Node 的 Web 全局对象和 console。
  const language = new Set(runInNewContext('Object.getOwnPropertyNames(globalThis)'))
  language.delete('console')
  const globals = Object.getOwnPropertyNames(globalThis).filter(key =>
    !language.has(key) && !key.startsWith('_') && !['require', 'module', 'exports'].includes(key)).sort()
  return [...new Set(['global', ...moduleIds])].map(id => {
    if (id !== 'global' && !/^node:[a-z][a-z0-9_/-]*$/.test(id)) throw new TypeError('Invalid module id ' + id)
    const args = [id, isBuiltin(id.slice(5)), id === 'global' ? globals : []]
    const members = id === 'global' ? ', ' + inspectGlobalMembers.toString() : ''
    return {
      id: 'reflect/' + id,
      filename: 'reflect-' + id.replace(/[:/]/g, '-') + '.mjs',
      source: 'return JSON.stringify(await (' + inspectModule.toString() + ')(...' + JSON.stringify(args) + members + '))',
    }
  })
}

export function mergeReflection(results) {
  const modules = Object.create(null)
  const apis = Object.create(null)
  const errors = []
  let runtime = {}
  for (const result of results) {
    if (!result.id.startsWith('reflect/')) continue
    const id = result.id.slice('reflect/'.length)
    if (Object.hasOwn(modules, id)) throw new Error('Duplicate probe ' + id)
    modules[id] = { available: null }
    if (result.status.toLowerCase() !== 'pass') {
      errors.push({ id, status: result.status, code: result.error?.code ?? result.error?.name })
      continue
    }
    try {
      const payload = JSON.parse(result.value ?? result.stdout)
      if (payload.id !== id || !payload.info || !payload.apis || !Array.isArray(payload.errors) ||
          ![true, false, null].includes(payload.info.available) ||
          Object.entries(payload.apis).some(([name, api]) =>
            api?.module !== id || !(name.startsWith(id + '.') || name.startsWith(id + '[')))) {
        throw new Error('Unexpected reflection result')
      }
      if (id === 'global' && payload.runtime) runtime = payload.runtime
      modules[id] = payload.info
      Object.assign(apis, payload.apis)
      for (const error of payload.errors) errors.push({ id, ...error })
    } catch {
      errors.push({ id, status: 'error', code: 'INVALID_REFLECTION_RESULT' })
    }
  }
  return { ...runtime, modules, apis, errors }
}

function totals() {
  return { total: 0, present: 0, matched: 0, missing: 0, partial: 0, untested: 0, platformLimited: 0 }
}

function count(summary, status, present) {
  summary.total++
  if (present) summary.present++
  const field = {
    PASS: 'matched', PARTIAL: 'partial', MISSING: 'missing', UNTESTED: 'untested', PLATFORM_LIMITED: 'platformLimited',
  }[status]
  summary[field]++
}

function compare(expected, actual, available, fields) {
  const differences = []
  let status = 'PASS'
  if (available == null) status = 'UNTESTED'
  else if (!available) status = 'MISSING'
  else {
    for (const key of fields) {
      if (expected[key] !== undefined && expected[key] !== actual[key]) differences.push(key)
    }
    if (differences.length) status = 'PARTIAL'
  }
  return { status, differences, reference: expected, target: actual ?? null }
}

function platformConstant(id, reference, target) {
  const platformChanged = ['platform', 'arch'].some(key =>
    reference[key] && target[key] && reference[key] !== target[key])
  if (!platformChanged) return false
  return id.startsWith('node:os.constants.') ||
    /^(?:node:constants|node:fs\.constants)\.(?:E[A-Z0-9]+|SIG[A-Z0-9]+|(?:O|S|RTLD|UV|PRIORITY)_\w+)$/.test(id)
}

// 结构的 PASS 只表示所采集字段一致，行为和平台集成由独立用例判定。
export function compareReflection(reference, target) {
  const modules = Object.create(null)
  const apis = Object.create(null)
  const summary = { modules: totals(), apis: totals() }
  for (const [id, expected] of Object.entries(reference.modules)) {
    const actual = target.modules[id]
    const available = expected.available ? actual?.available : null
    const row = compare(expected, actual, available, ['cjs', 'esm', 'bare', 'sameRequire', 'sameImport', 'esmDefault', 'kind', 'arity'])
    if (available && (expected.registrationOnly || actual.registrationOnly)) row.status = 'UNTESTED'
    modules[id] = { ...row, ...totals() }
    count(summary.modules, row.status, !!available)
  }
  for (const [id, expected] of Object.entries(reference.apis)) {
    const actual = target.apis[id]
    const module = expected.module
    const record = modules[module]
    let available = record.target?.available
    if (available && !actual) {
      available = false
      let parent = id
      while (parent.includes('.')) {
        parent = parent.slice(0, parent.lastIndexOf('.'))
        if (target.apis[parent]?.kind === 'accessor' && !target.apis[parent].esmKind) {
          available = null
          break
        }
      }
    }
    const row = compare(expected, actual, available, [
      'kind', 'arity', 'enumerable', 'configurable', 'writable', 'getter', 'setter', 'prototypeDepth', 'cjs', 'esm', 'constant',
      'esmKind', 'esmArity',
    ])
    if (row.differences.length === 1 && row.differences[0] === 'constant' && platformConstant(id, reference, target)) {
      row.status = 'PLATFORM_LIMITED'
    }
    apis[id] = { ...row, module }
    count(summary.apis, row.status, !!available)
    count(record, row.status, !!available)
  }
  const extra = Object.keys(target.apis).filter(id => !Object.hasOwn(reference.apis, id))
  return { summary, modules, apis, extra }
}
