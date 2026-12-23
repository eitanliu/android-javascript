import path from 'path-browserify'
import { canonical, resolver, builtinKey, modulePaths } from './resolver'
import { compileCommonJs, executeModule } from './esm'
import { registerMap } from './source-maps'
import { bindings } from './bindings'
import { prepareCalls, socketPattern } from './host-calls'
import { alternateCall, exposedOperation, hostOperation, isHostOperation, operationTarget } from './host-sync'
import { usageQueries } from './process-info'

function moduleFiles(sources, fs) {
  if (fs) {
    return {
      has: file => fs.existsSync(file) && fs.statSync(file).isFile(),
      get: file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : undefined,
      directory: dir => fs.existsSync(dir) && fs.statSync(dir).isDirectory(),
    }
  }
  const files = new Map()
  for (const [name, source] of Object.entries(sources)) {
    const file = canonical(name)
    if (files.has(file)) throw new Error('Duplicate module ' + file)
    files.set(file, source.replace(/^\uFEFF/, ''))
  }
  return files
}

export function createLoader(sources, builtins, memory, resources = false) {
  const files = moduleFiles(sources, memory ? builtins.fs : null)
  const cache = Object.create(null)
  const namespaces = new Map()
  let main
  function setMain(module) {
    main = module
    builtins.process.mainModule = module
  }
  const resolve = resolver(files, builtins)
  const plans = new Map()
  const aliases = new Map([
    [builtins.fs, 'fs'], [builtins.fs.promises, 'promises'], [builtins.process, 'process'],
    [builtins.process.report, 'report'], [builtins.process.memoryUsage, 'memoryUsage'],
    [builtins.dgram, 'dgram'], [builtins.tls, 'tls'], [builtins.assert, 'assert'], [builtins.assert.strict, 'assert'],
  ])
  for (const name of usageQueries) aliases.set(builtins.process[name], 'usage')
  aliases.set(builtins.process.memoryUsage.rss, 'usage')
  function globalKind(name) {
    // 仅识别本会话以前保存的真实模块和操作，不求值脚本注册的 getter。
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return
    const value = descriptor.value
    return aliases.get(value) ?? (isHostOperation(value) ? 'operation' : undefined)
  }
  const hasHostCalls = resources || Object.values(sources).some(text =>
    socketPattern.test(text) || !memory && /Sync\b|\b(?:chdir|loadEnvFile|writeReport|Utf8Stream)\b/.test(text))

  function prepare(source, directory = '/', module = false, lookup) {
    if (memory && !hasHostCalls && !socketPattern.test(source)) return
    function depends(specifier, mode = 'require') {
      if (!hasHostCalls || Object.hasOwn(builtins, builtinKey(specifier))) return
      try {
        return plan(resolve(specifier, directory, mode))
      } catch {
        // 依赖可能位于未执行的条件分支，实际 require 时再报告解析或语法错误。
        return undefined
      }
    }
    const compiled = prepareCalls(source, depends, module, memory, lookup)
    if (compiled) return { ...compiled, target: operationTarget }
  }
  function plan(file) {
    if (!hasHostCalls || file.endsWith('.json') || file.startsWith('node:')) return
    if (plans.has(file) && !memory) return plans.get(file)
    if (plans.get(file) === null) return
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

  function context(file, namespace, chain = []) {
    const dir = path.dirname(file)
    function resolveImport(name) {
      const specifier = String(name)
      return resolve(specifier.startsWith('file:') ? builtins.url.fileURLToPath(specifier) : specifier, dir, 'import')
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
        url: builtins.url.pathToFileURL(file).href,
        filename: file,
        dirname: dir,
        resolve(name) {
          const target = resolveImport(name)
          return target.startsWith('node:') ? target : builtins.url.pathToFileURL(target).href
        },
      },
      async load(name) {
        return importFile(resolveImport(name), chain)
      },
      export: publish,
      all(module) {
        for (const key of Object.keys(module)) {
          if (key !== 'default' && !Object.hasOwn(namespace, key)) publish(key, () => module[key])
        }
      },
    }
  }

  function importFile(file, chain) {
    if (chain.includes(file)) throw new Error('Cyclic ESM import requires prebundling: ' + file)
    if (namespaces.has(file)) return namespaces.get(file)
    const pending = Promise.resolve().then(async () => {
      const namespace = Object.create(null)
      Object.defineProperty(namespace, Symbol.toStringTag, { value: 'Module' })
      if (resolve.isModule(file)) {
        const host = plan(file)
        await executeModule(host?.source ?? files.get(file), context(file, namespace, [...chain, file]), false, host)
      } else {
        const value = plan(file)?.suspends ? await load(file, null, false, true) : load(file, null)
        namespace.default = value
        if (value && ['object', 'function'].includes(typeof value)) {
          const keys = file === 'node:module' ? Object.getOwnPropertyNames(value) : Object.keys(value)
          for (const key of keys) {
            if (['default', 'prototype', 'length', 'name'].includes(key) && typeof value === 'function') continue
            if (key !== 'default') namespace[key] = value[key]
          }
        }
      }
      return Object.freeze(namespace)
    })
    namespaces.set(file, pending)
    pending.catch(() => namespaces.delete(file))
    return pending
  }

  class Module {
    constructor(id, parent = null) {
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
      const compile = compileCommonJs(
        (host?.source ?? source).replace(/^#![^\n]*/, '') + '\n//# sourceURL=' + encodeURI(file),
        context(file, {}),
        host,
      )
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
      return loader(canonical(path.dirname(filename.endsWith('/') ? filename + 'index.js' : filename)))
    }

    static isBuiltin(name) {
      return typeof name === 'string' && Object.hasOwn(builtins, builtinKey(name))
    }

    static runMain(entry = '.') {
      const file = resolve(files.has('/' + entry) ? './' + entry : entry, '/')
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

  function load(file, parent, entry = false, allowHost = false) {
    if (file.startsWith('node:')) {
      const description = 'NativeModule ' + file.slice(5)
      if (!loadedModules.has(description)) {
        loadedModules.add(description)
        moduleLoadList.push(description)
      }
      return builtins[file.slice(5)]
    }
    if (resolve.isModule(file)) {
      throw Object.assign(new Error('Use import() to load ' + file), { code: 'ERR_REQUIRE_ESM' })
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
      if (extension === '.node') {
        throw new Error('Unsupported CommonJS extension: ' + extension)
      }
      const compile = extensions[extension] ?? extensions['.js']
      const pending = compile(module, file)
      return pending && plan(file)?.suspends ? pending.then(complete, failure) : complete()
    } catch (error) {
      return failure(error)
    }
  }

  function loader(dir, parent = null) {
    function requireModule(name) {
      return load(resolve(name, dir), parent)
    }
    if (hasHostCalls) alternateCall(requireModule, name => load(resolve(name, dir), parent, false, true))
    requireModule.resolve = name => resolve(name, dir)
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
  Module._cache = cache
  Module._extensions = extensions
  Module.builtinModules = Object.keys(builtins).flatMap(name => [name, 'node:' + name])
  return {
    require: loader('/'),
    prepare: source => prepare(source, '/', false, globalKind),
    execute: (source, host) => executeModule(source, context('/entry.mjs', {}), true, host),
  }
}
