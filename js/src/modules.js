import path from 'path-browserify'
import { canonical, resolver, builtinKey, modulePaths, prefixOnly, projectPaths } from './resolver'
import { compileCommonJs, executeModule, moduleRequirements } from './esm'
import { findSourceMap, getSourceMapsSupport, registerMap, setSourceMapsSupport, SourceMap } from './source-maps'
import { onVolumeChange } from './memory-volume'
import { bindings } from './bindings'
import { prepareCalls, processPattern, randomPattern, socketPattern } from './host-calls'
import { alternateCall, exposedOperation, hostOperation, isHostOperation, operationTarget } from './host-sync'
import { identityChanges, usageQueries } from './process-info'
import { prepareContexts } from './context-calls'
import { moduleAPI } from './module-api'

function moduleFiles(sources, fs, links = {}, nativeAddons = [], moduleData) {
  const resolveLink = projectPaths(links)
  const real = resolveLink ?? (file => file)
  const addons = new Set(nativeAddons.map(canonical))
  if (fs) {
    // 未加载的二进制可参与模块解析，不在内存卷中创建空文件。
    const folders = new Set()
    for (const file of [...addons, ...moduleData.keys()]) {
      for (let dir = path.dirname(file); !folders.has(dir); dir = path.dirname(dir)) folders.add(dir)
    }
    const pending = file => addons.has(file) || moduleData.has(file)
    return {
      has: file => pending(real(file)) || (fs.existsSync(file) && fs.statSync(file).isFile()),
      get: file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : undefined,
      directory: dir => folders.has(real(dir)) || (fs.existsSync(dir) && fs.statSync(dir).isDirectory()),
      real: file => pending(real(file)) ? real(file) : fs.realpathSync(file),
    }
  }
  const files = new Map()
  for (const [name, source] of Object.entries(sources)) {
    const file = canonical(name)
    if (files.has(file)) throw new Error('Duplicate module ' + file)
    files.set(file, source.replace(/^\uFEFF/, ''))
  }
  for (const file of addons) files.set(file, undefined)
  for (const file of moduleData.keys()) {
    if (files.has(file)) throw new Error('Duplicate module ' + file)
    files.set(file, undefined)
  }
  if (!resolveLink) return files
  return {
    keys: () => files.keys(),
    has: file => files.has(real(file)),
    get: file => files.get(real(file)),
    real,
  }
}

function validateAttributes(file, attributes = {}) {
  if (attributes == null || typeof attributes !== 'object') throw new TypeError('Expected import attributes')
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value !== 'string') throw new TypeError('Import attributes must be strings')
    if (key !== 'type' || value !== 'json') {
      throw Object.assign(new TypeError('Unsupported import attribute: ' + key), { code: 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED' })
    }
  }
  const json = Object.hasOwn(attributes, 'type')
  if (file.endsWith('.json') && !json) {
    throw Object.assign(new TypeError('Missing JSON import type'), { code: 'ERR_IMPORT_ATTRIBUTE_MISSING' })
  }
  if (!file.endsWith('.json') && json) {
    throw Object.assign(new TypeError('Expected a JSON module'), { code: 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE' })
  }
}

export function createLoader(sources, builtins, memory, resources = false, links, nativeAddons, moduleData = new Map()) {
  const files = moduleFiles(sources, memory ? builtins.fs : null, links, nativeAddons, moduleData)
  const wasmPaths = new Set(moduleData.keys())
  const lazyReads = memory && wasmPaths.size > 0
  const cache = Object.create(null)
  const namespaces = new Map()
  const completed = new Map()
  const builtinBindings = new Map()
  const evaluating = new Map()
  const linking = new WeakSet()
  const views = new WeakMap()
  const requirements = new Map()
  let main
  function setMain(module) {
    main = module
    builtins.process.mainModule = module
  }
  const resolve = resolver(files, builtins)
  const plans = new Map()
  // 同一个依赖可能由许多入口和重导出重复引用。卷变化时丢弃静态分析，已加载的模块仍遵守自身缓存规则。
  if (memory) onVolumeChange(builtins.fs, () => {
    plans.clear()
    resolve.clearManifests()
    for (const file of requirements.keys()) if (!completed.has(file)) requirements.delete(file)
  })
  const aliases = new Map([
    [builtins.child_process, 'child_process'],
    [builtins.zlib, 'zlib'],
    [builtins.fs, 'fs'], [builtins.fs.promises, 'promises'], [builtins.process, 'process'],
    [builtins.process.report, 'report'], [builtins.process.memoryUsage, 'memoryUsage'],
    [builtins.os, 'os'], [builtins.os.setPriority, 'control'], [builtins.os.getPriority, 'control'],
    [builtins.crypto, 'crypto'], [builtins.crypto.webcrypto, 'webcrypto'],
    [builtins.crypto.randomBytes, 'randomBytes'], [builtins.crypto.randomFillSync, 'random'],
    [builtins.crypto.checkPrimeSync, 'random'], [builtins.crypto.generatePrimeSync, 'random'],
    [builtins.crypto.createDiffieHellman, 'random'], [builtins.crypto.DiffieHellman, 'dhClass'],
    [builtins.crypto.getRandomValues, 'random'],
    [builtins.dgram, 'dgram'], [builtins.tls, 'tls'], [builtins.assert, 'assert'], [builtins.assert.strict, 'assert'],
  ])
  for (const name of ['spawnSync', 'execSync', 'execFileSync']) aliases.set(builtins.child_process[name], 'control')
  if (lazyReads) aliases.set(builtins.fs.readFileSync, 'moduleRead')
  aliases.set(builtins.sqlite, 'sqlite')
  aliases.set(builtins.sqlite.DatabaseSync, 'sqliteClass')
  for (const key of ['brotliCompressSync', 'brotliDecompressSync', 'zstdCompressSync']) {
    if (builtins.zlib[key]) aliases.set(builtins.zlib[key], 'codec')
  }
  for (const name of usageQueries) aliases.set(builtins.process[name], 'usage')
  for (const name of identityChanges) aliases.set(builtins.process[name], 'control')
  aliases.set(builtins.process.memoryUsage.rss, 'usage')
  function globalKind(name) {
    // 仅识别本会话以前保存的真实模块和操作，不求值脚本注册的 getter。
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return
    const value = descriptor.value
    return aliases.get(value) ?? (isHostOperation(value) ? 'operation' : undefined)
  }
  const platformCall = text => socketPattern.test(text) || randomPattern.test(text) || processPattern.test(text) ||
    /\b(?:zlib|Atomics|node:sqlite|child_process|AsyncLocalStorage|async_hooks)\b/.test(text)
  const hasHostCalls = resources || lazyReads || Object.values(sources).some(text =>
    platformCall(text) || !memory && /Sync\b|\b(?:chdir|loadEnvFile|writeReport|Utf8Stream)\b/.test(text))

  function prepare(source, directory = '/', module = false, lookup) {
    if (memory && !hasHostCalls && !platformCall(source) && !lookup) return
    function depends(specifier, mode = 'require') {
      if (!hasHostCalls || Module.isBuiltin(specifier)) return
      try {
        const file = resolve(specifier, directory, mode)
        const target = plan(file)
        if (mode === 'require' && resolve.isModule(file) && !target?.suspends && requiredGraph(file).suspends) {
          return { ...target, suspends: true }
        }
        return target
      } catch {
        // 依赖可能位于未执行的条件分支，实际 require 时再报告解析或语法错误。
        return undefined
      }
    }
    const compiled = prepareCalls(source, depends, module, memory, lookup, lazyReads)
    if (source.includes('getStore') && source.includes('await')) {
      const contextual = prepareContexts(compiled?.source ?? source, compiled?.name, module)
      if (contextual) return { ...compiled, ...contextual, target: operationTarget }
    }
    if (compiled) return { ...compiled, target: operationTarget }
  }
  function plan(file) {
    if (!hasHostCalls || wasmPaths.has(file) || file.endsWith('.json') || file.endsWith('.node') || file.startsWith('node:')) return
    if (plans.has(file)) return plans.get(file) ?? undefined
    plans.set(file, null)
    try {
      const compiled = prepare(files.get(file), path.dirname(file), resolve.isModule(file))
      plans.set(file, compiled)
      return compiled
    } catch (error) {
      plans.delete(file)
      throw error
    }
  }

  function importPath(name, directory, parent, loading = true) {
    return lookup(String(name), directory, 'import', parent, loading)
  }

  function requiredGraph(file) {
    if (requirements.has(file)) return requirements.get(file)
    const pending = new Set([file])
    const result = { asynchronous: false, suspends: false }
    for (const next of pending) {
      if (next.startsWith('node:')) continue
      if (wasmPaths.has(next)) {
        result.asynchronous = true
        break
      }
      if (resolve.isModule(next)) {
        const info = moduleRequirements(files.get(next))
        if (info.asynchronous) {
          result.asynchronous = true
          break
        }
        for (const specifier of info.dependencies) pending.add(importPath(specifier, path.dirname(next)))
      }
      if (plan(next)?.suspends) result.suspends = true
    }
    requirements.set(file, result)
    return result
  }

  function context(file, namespace, chain = []) {
    const dir = path.dirname(file)
    const resolveImport = name => importPath(name, dir, file)
    function link(target) {
      const origin = evaluating.get(file)
      if (!origin) return
      // 同时从多个入口 import 时，静态依赖可能已在另一条加载链上等待当前模块。
      for (let item = evaluating.get(target); item; item = evaluating.get(item.waiting)) {
        if (item === origin) {
          const partial = evaluating.get(target).namespace
          linking.add(partial)
          return partial
        }
      }
    }
    function publish(key, get) {
      if (!plan(file)?.exposed?.has(key)) {
        Object.defineProperty(namespace, key, { get, enumerable: true })
        return
      }
      let original
      let wrapped
      Object.defineProperty(namespace, key, {
        enumerable: true,
        get() {
          const current = get()
          if (current !== original) {
            original = current
            wrapped = exposedOperation(current, undefined)
          }
          return wrapped
        },
      })
    }
    return {
      sourceMap(source, url, offset) {
        registerMap(source, file, url, offset, files)
      },
      meta: {
        url: lookup.url(file),
        filename: file,
        dirname: dir,
        resolve(name) {
          const target = importPath(name, dir, file, false)
          return lookup.url(target)
        },
      },
      async load(name, options) {
        const target = resolveImport(name)
        if (options !== undefined && (options == null || typeof options !== 'object')) throw new TypeError('Invalid import options')
        validateAttributes(target, options?.with)
        return importFile(target, chain)
      },
      async loadStatic(name, attributes) {
        const target = resolveImport(name)
        validateAttributes(target, attributes)
        const partial = link(target)
        if (partial) return partial
        const origin = evaluating.get(file)
        if (origin) origin.waiting = target
        try {
          return await importFile(target, chain)
        } finally {
          if (origin) origin.waiting = undefined
        }
      },
      loadSync(name, attributes) {
        const target = resolveImport(name)
        validateAttributes(target, attributes)
        if (chain.includes(target) && evaluating.has(target)) {
          const partial = evaluating.get(target).namespace
          linking.add(partial)
          return partial
        }
        return importSync(target, chain)
      },
      initial(module, key) {
        if (!linking.has(module)) return module[key]
      },
      export: publish,
      all(modules) {
        const providers = new Map()
        for (const module of modules) {
          for (const key of Object.keys(module)) {
            if (key === 'default' || Object.hasOwn(namespace, key)) continue
            if (!providers.has(key)) providers.set(key, module)
            else if (providers.get(key) !== module) providers.set(key, null)
          }
        }
        for (const [key, module] of providers) if (module) publish(key, () => module[key])
      },
    }
  }

  function commonExports(file, namespace, value) {
    namespace.default = value
    if (file.endsWith('.json')) return
    const builtin = file.startsWith('node:')
    if (!builtin) namespace['module.exports'] = value
    if (value && ['object', 'function'].includes(typeof value)) {
      const bindings = builtin ? Object.create(null) : null
      const keys = file === 'node:module' ? Object.getOwnPropertyNames(value) : Object.keys(value)
      for (const key of keys) {
        if (key === 'default' || key === 'module.exports') continue
        if (['prototype', 'length', 'name'].includes(key) && typeof value === 'function') continue
        if (builtin) {
          bindings[key] = value[key]
          Object.defineProperty(namespace, key, { enumerable: true, get: () => bindings[key] })
        } else namespace[key] = value[key]
      }
      if (builtin) builtinBindings.set(bindings, value)
    }
  }

  function freezeNamespace(source, marker = false) {
    const value = Object.create(null)
    Object.defineProperty(value, Symbol.toStringTag, { value: 'Module' })
    const keys = Object.keys(source)
    if (marker) keys.push('__esModule')
    for (const key of keys.sort()) {
      if (marker && key === '__esModule') value[key] = true
      else Object.defineProperty(value, key, Object.getOwnPropertyDescriptor(source, key))
    }
    return Object.freeze(value)
  }

  function beginModule(file) {
    const namespace = Object.create(null)
    Object.defineProperty(namespace, Symbol.toStringTag, { value: 'Module' })
    evaluating.set(file, { namespace, waiting: undefined })
    return namespace
  }

  function finishModule(file, namespace) {
    // 环内模块已拿到该对象，完成初始化时必须保留对象身份。
    const result = linking.delete(namespace) ? Object.freeze(namespace) : freezeNamespace(namespace)
    completed.set(file, result)
    return result
  }

  function importSync(file, chain) {
    if (completed.has(file)) return completed.get(file)
    if (evaluating.has(file)) {
      throw Object.assign(new Error('Cyclic ESM require: ' + file), { code: 'ERR_REQUIRE_CYCLE_MODULE' })
    }
    const namespace = beginModule(file)
    try {
      if (resolve.isModule(file)) {
        const host = plan(file)
        const target = context(file, namespace, [...chain, file])
        executeModule(host?.source ?? files.get(file), target, false, host, true)
      } else commonExports(file, namespace, load(file, null))
      return finishModule(file, namespace)
    } finally {
      evaluating.delete(file)
    }
  }

  function importFile(file, chain) {
    if (completed.has(file)) return Promise.resolve(completed.get(file))
    if (chain.includes(file)) throw new Error('Cyclic ESM import requires prebundling: ' + file)
    if (namespaces.has(file)) return namespaces.get(file)
    const pending = Promise.resolve().then(async () => {
      if (completed.has(file)) {
        namespaces.delete(file)
        return completed.get(file)
      }
      const namespace = beginModule(file)
      try {
        if (wasmPaths.has(file)) {
          const module = await WebAssembly.compile(await builtins.fs.promises.readFile(file))
          const imports = Object.create(null)
          for (const { module: name } of WebAssembly.Module.imports(module)) {
            imports[name] ??= await importFile(importPath(name, path.dirname(file)), [...chain, file])
          }
          const instance = await WebAssembly.instantiate(module, imports)
          Object.assign(namespace, instance.exports)
        } else if (resolve.isModule(file)) {
          const host = plan(file)
          await executeModule(host?.source ?? files.get(file), context(file, namespace, [...chain, file]), false, host)
        } else {
          const value = plan(file)?.suspends ? await load(file, null, false, true) : load(file, null)
          commonExports(file, namespace, value)
        }
        return finishModule(file, namespace)
      } finally {
        evaluating.delete(file)
        namespaces.delete(file)
      }
    })
    namespaces.set(file, pending)
    pending.catch(() => namespaces.delete(file))
    return pending
  }

  function requireView(namespace) {
    if (Object.hasOwn(namespace, 'module.exports')) return namespace['module.exports']
    if (!Object.hasOwn(namespace, 'default') || Object.hasOwn(namespace, '__esModule')) return namespace
    if (!views.has(namespace)) views.set(namespace, freezeNamespace(namespace, true))
    return views.get(namespace)
  }

  class Module {
    constructor(id = '', parent = null) {
      this.id = id
      this.filename = id
      this.path = path.dirname(id)
      this.loaded = false
      this.parent = parent
      this.children = []
      this.paths = modulePaths(this.path)
      this.exports = {}
      this.require = loader(this.path, this)
    }

    _compile(source, file) {
      const host = source === files.get(file) ? plan(file) : prepare(source, path.dirname(file))
      const body = (host?.source ?? source).replace(/^#![^\n]*/, '') + '\n//# sourceURL=' + encodeURI(file)
      const compile = !host && lookup.customWrapper()
        ? new Function('return ' + Module.wrap(body))()
        : compileCommonJs(body, context(file, {}), host)
      const args = [this.exports, this.require, this, file, path.dirname(file)]
      if (host) args.push(host.target)
      const result = compile.apply(this.exports, args)
      if (host?.suspends) return result
    }

    static createRequire(base) {
      const filename = base instanceof URL || (typeof base === 'string' && base.startsWith('file:'))
        ? builtins.url.fileURLToPath(base) : base
      if (typeof filename !== 'string' || !filename.startsWith('/')) {
        throw Object.assign(new TypeError('Expected an absolute path or file URL'), { code: 'ERR_INVALID_ARG_VALUE' })
      }
      const parent = filename.endsWith('/') ? filename + 'index.js' : filename
      return loader(canonical(path.dirname(parent)), null, parent)
    }

    static isBuiltin(name) {
      return typeof name === 'string' && !prefixOnly.has(name) && Object.hasOwn(builtins, builtinKey(name))
    }

    static runMain(entry = '.') {
      const file = lookup(files.has('/' + entry) ? './' + entry : entry, '/', 'require')
      if (resolve.isModule(file)) {
        globalThis.process.argv[1] = file
        return importFile(file, [])
      }
      return load(file, null, true, true)
    }
  }

  const extensions = Object.create(null)
  extensions['.js'] = (module, file) => module._compile(files.get(file), file)
  extensions['.json'] = (module, file) => {
    module.exports = JSON.parse(files.get(file))
  }
  const loadAddon = (module, file) => builtins.process.dlopen(module, file)
  extensions['.node'] = loadAddon

  function load(file, parent, entry = false, allowHost = false) {
    if (wasmPaths.has(file)) throw new SyntaxError('Invalid or unexpected token')
    if (file.startsWith('node:')) {
      const description = 'NativeModule ' + file.slice(5)
      if (!loadedModules.has(description)) {
        loadedModules.add(description)
        moduleLoadList.push(description)
        if (file === 'node:punycode') {
          const warning = Object.assign(new Error('The `punycode` module is deprecated. Please use a userland alternative instead.'), {
            name: 'DeprecationWarning', code: 'DEP0040',
          })
          process.nextTick(() => process.emitWarning(warning))
        }
      }
      return builtins[file.slice(5)]
    }
    if (resolve.isModule(file)) {
      const graph = requiredGraph(file)
      if (graph.asynchronous) {
        throw Object.assign(new Error('Use import() for a module with top-level await: ' + file), {
          code: 'ERR_REQUIRE_ASYNC_MODULE',
        })
      }
      if (completed.has(file)) return requireView(completed.get(file))
      if (graph.suspends) {
        if (!allowHost) {
          throw Object.assign(new Error('This require needs a supported script call site'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
        }
        return importFile(file, []).then(requireView)
      }
      return requireView(importSync(file, []))
    }
    if (cache[file]) {
      const existing = cache[file]
      if (parent && !parent.children.includes(existing)) parent.children.push(existing)
      if (entry) setMain(existing)
      return existing.exports
    }
    if (!allowHost && plan(file)?.suspends) {
      throw Object.assign(new Error('This require needs a supported script call site'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
    }
    const module = new Module(file, parent)
    if (parent) parent.children.push(module)
    if (entry) {
      setMain(module)
      module.id = '.'
      globalThis.process.argv[1] = file
    }
    // 在执行前缓存，允许循环引用读取部分初始化的 exports。
    cache[file] = module
    function failure(error) {
      delete cache[file]
      if (parent) parent.children = parent.children.filter(child => child !== module)
      if (main === module) setMain(undefined)
      throw error
    }
    function complete() {
      for (const key of plan(file)?.exposed ?? []) {
        if (key === 'default' && typeof module.exports === 'function') {
          module.exports = exposedOperation(module.exports, undefined)
        } else if (module.exports && Object.hasOwn(module.exports, key)) {
          module.exports[key] = exposedOperation(module.exports[key], module.exports)
        }
      }
      module.loaded = true
      return module.exports
    }
    try {
      const extension = path.extname(file)
      const compile = extensions[extension] ?? (extension === '.node' ? loadAddon : extensions['.js'])
      const pending = compile(module, file)
      return pending && plan(file)?.suspends ? pending.then(complete, failure) : complete()
    } catch (error) {
      return failure(error)
    }
  }

  function loader(dir, parent = null, filename = parent?.filename) {
    const locate = (name, loading = true) => lookup(name, dir, 'require', filename, loading)
    function requireModule(name) {
      return load(locate(name), parent)
    }
    if (hasHostCalls) alternateCall(requireModule, name => load(locate(name), parent, false, true))
    requireModule.resolve = name => locate(name, false)
    requireModule.resolve.paths = name => Module.isBuiltin(name) ? null : modulePaths(dir)
    requireModule.cache = cache
    requireModule.extensions = extensions
    Object.defineProperty(requireModule, 'main', { get: () => main })
    return requireModule
  }

  builtins.module = Module
  builtins.process.binding = bindings(builtins)
  const loadedModules = new Set()
  const moduleLoadList = []
  builtins.process.getBuiltinModule = name => {
    if (typeof name !== 'string') throw new TypeError('Expected a module name')
    return Module.isBuiltin(name) ? load('node:' + builtinKey(name), null) : undefined
  }
  builtins.process.mainModule = undefined
  Object.defineProperty(builtins.process, 'moduleLoadList', { enumerable: true, configurable: true, value: moduleLoadList })
  function loadEnvironment(text) {
    const env = builtins.util.parseEnv(text)
    for (const [key, value] of Object.entries(env)) builtins.process.env[key] ??= value
  }
  builtins.process.loadEnvFile = memory
    ? (name = '.env') => loadEnvironment(builtins.fs.readFileSync(name, 'utf8'))
    : hostOperation('loadEnvFile', async (name = '.env') => loadEnvironment(await builtins.fs.promises.readFile(name, 'utf8')))
  Module.Module = Module
  const lookup = moduleAPI(Module, files, builtins.url, resolve, file => cache[file] || completed.has(file), file => {
    plans.delete(file)
    requirements.delete(file)
  })
  for (const key of ['isBuiltin', 'createRequire', 'runMain']) {
    Object.defineProperty(Module, key, { enumerable: true })
  }
  Object.assign(Module, { SourceMap, findSourceMap, getSourceMapsSupport, setSourceMapsSupport })
  // 内置模块默认导出始终是原对象，具名绑定只在显式同步时更新，导出名称集合保持不变。
  Module.syncBuiltinESMExports = function syncBuiltinESMExports() {
    for (const [bindings, value] of builtinBindings) {
      for (const key of Object.keys(bindings)) bindings[key] = value[key]
    }
  }
  Module._cache = cache
  Module._extensions = extensions
  Module.builtinModules = Object.freeze(Object.keys(builtins).map(name => prefixOnly.has(name) ? 'node:' + name : name).sort())
  return {
    require: loader('/'),
    preload: specifier => importFile(importPath(specifier, process.cwd()), []),
    prepare: source => prepare(source, '/', false, globalKind),
    execute: (source, host) => executeModule(source, context('/entry.mjs', {}), true, host),
  }
}
