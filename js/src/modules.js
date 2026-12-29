import path from 'path-browserify'
import { canonical, resolver, builtinKey, modulePaths, prefixOnly, projectPaths } from './resolver'
import { compileCommonJs, executeModule, moduleRequirements } from './esm'
import { findSourceMap, getSourceMapsSupport, registerMap, setSourceMapsSupport, SourceMap } from './source-maps'
import { onVolumeChange } from './memory-volume'
import { bindings } from './bindings'
import { invalidArgumentType } from './platform-operations'
import { contextPattern, inspectorPattern, prepareCalls, processPattern, randomPattern, socketPattern } from './host-calls'
import { alternateCall, exposedOperation, hostOperation, isHostOperation, operationTarget } from './host-sync'
import { identityChanges, usageQueries } from './process-info'
import { sqliteKind } from './sqlite/native'
import { prepareContexts } from './context-calls'
import { moduleAPI } from './module-api'
import { constructorNames } from './properties'
import { typeScriptFile } from './module-types'
import { markNamespace } from './util-types'
import { isContextFunction } from './vm'
import { installTestDiscovery } from './test-run'
import { installModuleTracker } from './test-mock'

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

function importOptions(options) {
  if (options !== undefined && (!options || !['object', 'function'].includes(typeof options))) {
    throw new TypeError('The second argument to import() must be an object')
  }
  const attributes = options?.with
  if (attributes === undefined) return
  if (!attributes || !['object', 'function'].includes(typeof attributes)) throw new TypeError("The 'with' option must be an object")
  const result = Object.create(null)
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value !== 'string') throw new TypeError('Import attribute value must be a string')
    result[key] = value
  }
  return result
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

export function createLoader(sources, builtins, memory, resources = false, links, nativeAddons, moduleData = new Map(),
  coverage, testFileAccess, mounted = false, preserveMemoryFileCalls = false) {
  const files = moduleFiles(sources, memory ? builtins.fs : null, links, nativeAddons, moduleData)
  const wasmPaths = new Set([...moduleData.keys()].filter(file => file.endsWith('.wasm')))
  // 需要同步回调的项目可自行预读资源并只用异步接口访问挂载点，保留内存文件的同步语义。
  const lazyReads = memory && !preserveMemoryFileCalls && moduleData.size > 0
  const rewriteMounts = mounted && !preserveMemoryFileCalls
  const cache = Object.create(null)
  const namespaces = new Map()
  const completed = new Map()
  const mocks = new Map()
  let originals

  function replacement(file) {
    if (mocks.size) return mocks.get(lookup.url(file))
  }
  const builtinBindings = new Map()
  const evaluating = new Map()
  const instantiated = new Map()
  const linking = new WeakSet()
  // 星号导出按词法绑定消歧。不能读取当前值来比较，值可能相同、尚未初始化或之后发生变化。
  const identities = new WeakMap()
  function bindingsOf(namespace) {
    let names = identities.get(namespace)
    if (!names) identities.set(namespace, names = new Map())
    return names
  }
  function identity(namespace, key) {
    const names = bindingsOf(namespace)
    if (!names.has(key)) names.set(key, {})
    return names.get(key)
  }
  const views = new WeakMap()
  const requirements = new Map()
  function setMain(module) {
    const entry = { value: module, enumerable: true, configurable: true, writable: true }
    Object.defineProperty(builtins.process, 'mainModule', entry)
    Object.defineProperty(module.require, 'main', entry)
    // 宿主 runModule 后的直接求值使用会话入口。各模块之前创建的 require 仍保留当时的值。
    Object.defineProperty(rootRequire, 'main', entry)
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
    [builtins.inspector, 'inspector'], [builtins['inspector/promises'], 'inspector'],
    [builtins.inspector.open, 'inspectorOpen'], [builtins.inspector.waitForDebugger, 'control'], [builtins.inspector.close, 'control'],
    [builtins.vm, 'vm'], [builtins.vm.Script, 'scriptFactory'], [builtins.vm.createScript, 'scriptFactory'],
    [builtins.vm.compileFunction, 'vmCompiler'],
    [builtins.vm.runInContext, 'control'], [builtins.vm.runInNewContext, 'control'],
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
  const nativeSqlite = sqliteKind(builtins.sqlite.DatabaseSync) === 'sqliteClass'
  for (const key of ['brotliCompressSync', 'brotliDecompressSync', 'zstdCompressSync', 'zstdDecompressSync']) {
    if (builtins.zlib[key]) aliases.set(builtins.zlib[key], 'codec')
  }
  if (builtins['zlib/iter']) {
    const transforms = builtins['zlib/iter']
    aliases.set(transforms, 'zlib')
    for (const key of ['compressBrotliSync', 'decompressBrotliSync', 'compressZstdSync', 'decompressZstdSync']) {
      aliases.set(transforms[key], 'codec')
    }
  }
  for (const name of usageQueries) aliases.set(builtins.process[name], 'usage')
  for (const name of identityChanges) aliases.set(builtins.process[name], 'control')
  aliases.set(builtins.process.memoryUsage.rss, 'usage')
  function globalKind(name) {
    // 仅识别本会话以前保存的真实模块和操作，不求值脚本注册的 getter。
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return
    const value = descriptor.value
    if (name === 'require' && value === rootRequire) return 'require'
    if (isContextFunction(value)) return 'vmCallable'
    return aliases.get(value) ?? sqliteKind(value) ?? (isHostOperation(value) ? 'operation' : undefined)
  }
  const platformCall = text => contextPattern.test(text) || inspectorPattern.test(text) || socketPattern.test(text) ||
    randomPattern.test(text) || processPattern.test(text) ||
    /\b(?:zlib|Atomics|node:sqlite|child_process|AsyncLocalStorage|async_hooks|stripTypeScriptTypes)\b/.test(text)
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
    // 挂载宿主目录时，入口和模块都可能需要等待磁盘访问。
    const compiled = prepareCalls(source, depends, module, memory && !rewriteMounts, lookup, lazyReads, rewriteMounts, nativeSqlite)
    if (source.includes('getStore') && source.includes('await')) {
      const contextual = prepareContexts(compiled?.source ?? source, compiled?.name, module)
      if (contextual) return { ...compiled, ...contextual, target: operationTarget }
    }
    if (compiled) return { ...compiled, target: operationTarget }
  }
  function sourcePlan(file, source, module = false) {
    const profile = coverage?.compile(file, source, module)
    const host = prepare(profile?.source ?? source, path.dirname(file), module)
    return profile ? { ...host, source: host?.source ?? profile.source, profile } : host
  }
  function plan(file) {
    // 启动时尚未注册的钩子可能生成新的宿主调用，必须以本次实际源码为准。
    if (!coverage && !hasHostCalls && !lookup.hasSource(file)) return
    if (wasmPaths.has(file) || lookup.isDataJson(file) || file.endsWith('.json') || file.endsWith('.node') || file.startsWith('node:')) return
    if (plans.has(file)) return plans.get(file) ?? undefined
    plans.set(file, null)
    try {
      const compiled = sourcePlan(file, files.get(file), resolve.isModule(file))
      plans.set(file, compiled)
      return compiled
    } catch (error) {
      plans.delete(file)
      throw error
    }
  }

  function importPath(name, directory, parent, loading = true, attributes) {
    return lookup(String(name), directory, 'import', parent, loading, undefined, attributes)
  }

  function requiredGraph(file, links) {
    if ((!links || completed.has(file)) && requirements.has(file)) return requirements.get(file)
    const pending = new Set([file])
    const result = { asynchronous: false, suspends: false }
    function visit(next) {
      if (next.startsWith('node:') || replacement(next)) return
      if (wasmPaths.has(next)) {
        result.asynchronous = true
        return
      }
      if (resolve.isModule(next)) {
        const info = moduleRequirements(files.get(next))
        if (info.asynchronous) {
          result.asynchronous = true
          return
        }
        const dir = path.dirname(next)
        if (links) {
          // 同步加载先检查整张图，再执行模块。钩子只在实际加载时求值，预检结果限本次调用复用。
          const targets = new Map()
          links.set(next, targets)
          for (const { name: specifier, attributes } of info.dependencies) {
            const key = JSON.stringify([specifier, attributes])
            if (targets.has(key)) continue
            const target = lookup(specifier, dir, 'import', next, true, pending, attributes)
            targets.set(key, target)
            if (pending.has(target)) continue
            pending.add(target)
            visit(target)
            if (result.asynchronous) return
          }
        } else {
          // 编译期的宿主调用分析不能执行用户钩子，分支可能永远不会真正加载。
          for (const { name, attributes } of info.dependencies) {
            if (name.startsWith('data:')) pending.add(lookup.dataFile(name, attributes))
            else pending.add(resolve(name.startsWith('file:') ? builtins.url.fileURLToPath(name) : name, dir, 'import', next))
          }
        }
      }
      if (plan(next)?.suspends) result.suspends = true
    }
    if (links) {
      // 依赖钩子按深度优先顺序触发。普通静态分析仍迭代遍历，避免大项目增加调用栈。
      visit(file)
    } else {
      for (const next of pending) {
        visit(next)
        if (result.asynchronous) break
      }
      requirements.set(file, result)
    }
    return result
  }

  function context(file, namespace, chain = [], links, entry = false, synchronous = false) {
    const dir = path.dirname(file)
    const address = lookup.url(file)
    const resolveImport = (name, attributes) => importPath(name, dir, file, true, attributes)
    // 同一份静态依赖在预链接和执行阶段要共享命名空间，动态导入则按替身的 cache 选项处理。
    let linked
    function staticMock(target) {
      if (linked?.has(target)) return linked.get(target)
      const record = replacement(target)
      if (!record) return
      const view = record.imported()
      linked ??= new Map()
      linked.set(target, view)
      return view
    }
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
    const locals = new Map()
    const stars = new Map()
    function publish(key, get, local, configurable = false) {
      if (local !== undefined) {
        if (!locals.has(local)) locals.set(local, identity(namespace, key))
        bindingsOf(namespace).set(key, locals.get(local))
      }
      if (!plan(file)?.exposed?.has(key)) {
        Object.defineProperty(namespace, key, { get, enumerable: true, configurable })
        return
      }
      let original
      let wrapped
      Object.defineProperty(namespace, key, {
        enumerable: true,
        configurable,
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
        main: entry,
        url: address,
        ...(address.startsWith('data:') ? {} : { filename: file, dirname: dir }),
        resolve(name) {
          if (address.startsWith('data:') && /^(?:data|file):/.test(name)) return new URL(name).href
          const target = importPath(name, dir, file, false)
          return lookup.url(target)
        },
      },
      async load(name, options) {
        const attributes = importOptions(options)
        const target = lookup.async ? await lookup.async(name, dir, file, attributes) : resolveImport(name, attributes)
        // data: 已在默认加载器按 MIME 类型校验，不能从虚拟路径扩展名推断。
        if (!lookup.isData(target)) validateAttributes(target, attributes)
        return importFile(target, chain)
      },
      early(name, attributes) {
        const target = links?.get(file)?.get(JSON.stringify([name, attributes])) ?? resolveImport(name, attributes)
        const selected = staticMock(target)
        if (selected) return selected
        if (completed.has(target)) return completed.get(target)
        const active = evaluating.get(target) ?? instantiated.get(target)
        if (active) {
          linking.add(active.namespace)
          return active.namespace
        }
        if (!resolve.isModule(target)) return importSync(target, chain, links)
        const pending = newNamespace()
        const host = plan(target)
        const scope = context(target, pending, [...chain, target], links, false, synchronous)
        const gate = synchronous ? null : Promise.withResolvers()
        scope.pause = gate?.promise ?? true
        const task = executeModule(host?.source ?? files.get(target), scope, false, host, synchronous)
        if (synchronous) task.next()
        linking.add(pending)
        instantiated.set(target, {
          namespace: pending,
          resume() {
            if (synchronous) return task.next().value
            gate.resolve()
            return task
          },
        })
        return pending
      },
      async loadStatic(name, attributes) {
        const target = links?.get(file)?.get(JSON.stringify([name, attributes])) ??
          (lookup.async ? await lookup.async(name, dir, file, attributes) : resolveImport(name, attributes))
        if (!lookup.isData(target)) validateAttributes(target, attributes)
        const selected = staticMock(target)
        if (selected) return selected
        const partial = link(target)
        if (partial) return partial
        const origin = evaluating.get(file)
        if (origin) origin.waiting = target
        try {
          return await importFile(target, chain, links)
        } finally {
          if (origin) origin.waiting = undefined
        }
      },
      loadSync(name, attributes) {
        const target = links?.get(file)?.get(JSON.stringify([name, attributes])) ?? resolveImport(name, attributes)
        if (!lookup.isData(target)) validateAttributes(target, attributes)
        const selected = staticMock(target)
        if (selected) return selected
        if (chain.includes(target) && evaluating.has(target)) {
          const partial = evaluating.get(target).namespace
          linking.add(partial)
          return partial
        }
        return importSync(target, chain, links)
      },
      initial(module, key) {
        if (!linking.has(module)) return module[key]
      },
      export: publish,
      forward(key, module, original) {
        bindingsOf(namespace).set(key, identity(module, original))
      },
      all(module) {
        // 后面的静态依赖可能反向导入当前模块。前面已完成的星号导出要在进入下一条边之前可见。
        for (const key of Object.keys(module)) {
          if (key === 'default') continue
          const binding = identity(module, key)
          if (stars.has(key)) {
            if (stars.get(key) !== binding) {
              delete namespace[key]
              bindingsOf(namespace).delete(key)
              stars.set(key, null)
            }
          } else if (!Object.hasOwn(namespace, key)) {
            stars.set(key, binding)
            bindingsOf(namespace).set(key, binding)
            publish(key, () => module[key], undefined, true)
          }
        }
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
      for (const key of Object.keys(value)) {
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
    const value = markNamespace(Object.create(null))
    if (identities.has(source)) identities.set(value, identities.get(source))
    Object.defineProperty(value, Symbol.toStringTag, { value: 'Module' })
    const keys = Object.keys(source)
    if (marker) keys.push('__esModule')
    for (const key of keys.sort()) {
      if (marker && key === '__esModule') value[key] = true
      else Object.defineProperty(value, key, Object.getOwnPropertyDescriptor(source, key))
    }
    return Object.freeze(value)
  }

  function newNamespace() {
    const namespace = markNamespace(Object.create(null))
    Object.defineProperty(namespace, Symbol.toStringTag, { value: 'Module' })
    return namespace
  }

  function beginModule(file) {
    const pending = instantiated.get(file)
    instantiated.delete(file)
    const namespace = pending?.namespace ?? newNamespace()
    evaluating.set(file, { namespace, waiting: undefined })
    return { namespace, resume: pending?.resume }
  }

  function finishModule(file, namespace) {
    // 环内模块已拿到该对象，完成初始化时必须保留对象身份。
    const result = linking.delete(namespace) ? Object.freeze(namespace) : freezeNamespace(namespace)
    completed.set(file, result)
    return result
  }

  // data: JSON 只产生默认导出，不登记 CommonJS 文件缓存。
  function jsonValue(file) {
    try {
      return JSON.parse(files.get(file).replace(/^\uFEFF/, ''))
    } catch (error) {
      error.message = lookup.url(file) + ': ' + error.message
      throw error
    }
  }

  function importSync(file, chain, links) {
    if (completed.has(file)) return completed.get(file)
    if (evaluating.has(file)) {
      throw Object.assign(new Error('Cyclic ESM require: ' + file), { code: 'ERR_REQUIRE_CYCLE_MODULE' })
    }
    const { namespace, resume } = beginModule(file)
    try {
      if (resume) resume()
      else if (lookup.isDataJson(file)) namespace.default = jsonValue(file)
      else if (resolve.isModule(file)) {
        const host = plan(file)
        const target = context(file, namespace, [...chain, file], links, false, true)
        executeModule(host?.source ?? files.get(file), target, false, host, true)
      } else commonExports(file, namespace, load(file, null))
      return finishModule(file, namespace)
    } finally {
      evaluating.delete(file)
    }
  }

  function importFile(file, chain, links, entry = false) {
    const selected = replacement(file)
    if (selected) return Promise.resolve(selected.imported())
    if (completed.has(file)) return Promise.resolve(completed.get(file))
    if (chain.includes(file)) throw new Error('Cyclic ESM import requires prebundling: ' + file)
    if (namespaces.has(file)) return namespaces.get(file)
    const pending = Promise.resolve().then(async () => {
      if (completed.has(file)) {
        namespaces.delete(file)
        return completed.get(file)
      }
      const { namespace, resume } = beginModule(file)
      try {
        if (resume) await resume()
        else if (lookup.isDataJson(file)) namespace.default = jsonValue(file)
        else if (wasmPaths.has(file)) {
          const module = await WebAssembly.compile(await builtins.fs.promises.readFile(file))
          const imports = Object.create(null)
          for (const { module: name } of WebAssembly.Module.imports(module)) {
            imports[name] ??= await importFile(importPath(name, path.dirname(file)), [...chain, file])
          }
          const instance = await WebAssembly.instantiate(module, imports)
          Object.assign(namespace, instance.exports)
        } else if (resolve.isModule(file)) {
          const host = plan(file)
          await executeModule(host?.source ?? files.get(file), context(file, namespace, [...chain, file], links, entry), false, host)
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

  const parents = new WeakMap()
  let preloading = false

  function moduleDirectory(parent) {
    const dir = parent?.id && parent.filename ? path.dirname(parent.filename) : '.'
    return path.resolve('/', process.cwd(), dir)
  }

  function sourceFile(filename) {
    // 虚拟模块的内部键不参与文件系统路径规范化。
    return filename.startsWith('/') ? filename : path.resolve('/', process.cwd(), filename)
  }

  function moduleSource(module, filename) {
    const file = sourceFile(filename)
    const source = cache[file] === module ? files.get(file) : lookup.manualSource(file)
    if (source !== undefined) return source
    throw Object.assign(new Error("ENOENT: no such file or directory, open '" + filename + "'"), {
      code: 'ENOENT', errno: -2, syscall: 'open', path: filename,
    })
  }

  class Module {
    constructor(id = '', parent) {
      if (typeof id !== 'string') {
        throw Object.assign(new TypeError('Expected a module path'), { code: 'ERR_INVALID_ARG_TYPE' })
      }
      this.id = id
      this.path = path.dirname(id)
      this.exports = {}
      parents.set(this, parent)
      if (parent?.children) parent.children.push(this)
      this.filename = null
      this.loaded = false
      this.children = []
    }

    require(id) {
      if (typeof id !== 'string' || !id) {
        throw Object.assign(new TypeError('Expected a non-empty module id'), {
          code: typeof id === 'string' ? 'ERR_INVALID_ARG_VALUE' : 'ERR_INVALID_ARG_TYPE',
        })
      }
      return load(lookup(id, moduleDirectory(this), 'require', this?.filename), this)
    }

    load(filename) {
      if (this.loaded) {
        throw Object.assign(new Error('Module is already loaded'), { code: 'ERR_INTERNAL_ASSERTION' })
      }
      this.filename ??= filename
      if (typeof filename !== 'string') {
        throw Object.assign(new TypeError('Expected a module path'), { code: 'ERR_INVALID_ARG_TYPE' })
      }
      this.paths ??= modulePaths(path.resolve('/', process.cwd(), path.dirname(filename)))
      const name = path.basename(filename)
      let compile
      for (let dot = name.indexOf('.', 1); dot >= 0; dot = name.indexOf('.', dot + 1)) {
        compile = extensions[name.slice(dot)]
        if (compile) break
      }
      compile ??= filename.endsWith('.node') ? loadAddon : extensions['.js']
      const pending = compile(this, filename)
      if (pending?.then && plan(sourceFile(filename))?.suspends) {
        return pending.then(() => {
          this.loaded = true
        })
      }
      this.loaded = true
    }

    _compile(source, file) {
      const filename = sourceFile(file)
      const host = source === files.get(filename) ? plan(filename) : sourcePlan(filename, source)
      const body = (host?.source ?? source).replace(/^#![^\n]*/, '') + '\n//# sourceURL=' + encodeURI(file)
      const profile = host?.profile
      const compile = !host?.target && lookup.customWrapper()
        ? profile
          ? new Function(profile.binding, 'return ' + Module.wrap(body))(profile.hit)
          : new Function('return ' + Module.wrap(body))()
        : compileCommonJs(body, context(filename, {}), host)
      const args = [this.exports, loader(moduleDirectory(this), this), this, file, path.dirname(file)]
      if (host?.target) args.push(host.target)
      const result = compile.apply(this.exports, args)
      if (host?.suspends) return result
    }

    static createRequire(base) {
      let filename = base
      if (base instanceof URL || typeof base === 'string' && !base.startsWith('/')) {
        // URL 的协议名不区分大小写。无效 URL 和非文件 URL 统一按入口参数错误处理。
        try {
          filename = builtins.url.fileURLToPath(new URL(base))
        } catch {
          filename = undefined
        }
      }
      if (typeof filename !== 'string' || !filename.startsWith('/')) {
        throw Object.assign(new TypeError('Expected an absolute path or file URL'), { code: 'ERR_INVALID_ARG_VALUE' })
      }
      const parent = new Module(filename.endsWith('/') ? filename + 'noop.js' : filename)
      parent.filename = parent.id
      const dir = canonical(parent.path)
      parent.paths = modulePaths(dir)
      return loader(dir, parent)
    }

    static isBuiltin(name) {
      return typeof name === 'string' && !prefixOnly.has(name) && Object.hasOwn(builtins, builtinKey(name))
    }

    static runMain(entry = '.') {
      const file = lookup(files.has('/' + entry) ? './' + entry : entry, '/', 'require')
      if (resolve.isModule(file)) {
        // 真实 ESM 文件入口不创建 CommonJS 主模块。保留先前 CJS 入口或调用方替换过的对象。
        const descriptor = Object.getOwnPropertyDescriptor(builtins.process, 'mainModule')
        if (descriptor?.configurable && Object.hasOwn(descriptor, 'value') && descriptor.value === undefined) {
          delete builtins.process.mainModule
        }
        globalThis.process.argv[1] = file
        return importFile(file, [], undefined, true)
      }
      return load(file, null, true, true)
    }
  }

  Object.defineProperties(Module.prototype, {
    constructor: { get: () => Module, configurable: false },
    isPreloading: { get: () => preloading },
    parent: {
      get() {
        return parents.get(this)
      },
      set(value) {
        parents.set(this, value)
      },
    },
  })
  for (const key of ['require', 'load', '_compile']) {
    Object.defineProperty(Module.prototype, key, { enumerable: true })
  }
  Module._preloadModules = function (requests) {
    if (!Array.isArray(requests)) return
    const previous = preloading
    preloading = true
    try {
      const parent = new Module('internal/preload', null)
      parent.paths = modulePaths(moduleDirectory(parent))
      for (const request of requests) parent.require(request)
    } finally {
      preloading = previous
    }
  }

  const extensions = Object.create(null)
  extensions['.js'] = (module, file) => {
    const source = moduleSource(module, file)
    const filename = sourceFile(file)
    if (resolve.isModule(filename)) {
      module.exports = load(filename, module.parent)
    } else return module._compile(source, file)
  }
  extensions['.json'] = (module, file) => {
    module.exports = JSON.parse(moduleSource(module, file))
  }
  const loadAddon = (module, file) => builtins.process.dlopen(module, file)
  extensions['.node'] = loadAddon

  function loadBuiltin(file) {
    const description = 'NativeModule ' + file.slice(5)
    if (!loadedModules.has(description)) {
      // constants 首次导入时冻结快照。只有已加载 crypto 或其 TLS 入口才会带上动态字段。
      if (file === 'node:constants' && ['crypto', 'tls', 'https', 'http2'].some(name => loadedModules.has('NativeModule ' + name))) {
        const table = builtins.crypto.constants
        if (Object.prototype.propertyIsEnumerable.call(table, 'defaultCipherList')) {
          builtins.constants = Object.freeze({ ...builtins.constants, defaultCipherList: table.defaultCipherList })
        }
      }
      loadedModules.add(description)
      moduleLoadList.push(description)
      if (file === 'node:wasi') {
        process.emitWarning('WASI is an experimental feature and might change at any time', 'ExperimentalWarning')
      }
      if (file === 'node:stream/iter' || file === 'node:zlib/iter') {
        process.emitWarning(file.slice(5) + ' is an experimental feature and might change at any time', 'ExperimentalWarning')
      }
      if (file === 'node:punycode') {
        const warning = Object.assign(new Error('The `punycode` module is deprecated. Please use a userland alternative instead.'), {
          name: 'DeprecationWarning', code: 'DEP0040',
        })
        process.emitWarning(warning)
      }
    }
    const value = builtins[file.slice(5)]
    if (originals && value && typeof value === 'object') originals.add(value)
    return value
  }

  function load(file, parent, entry = false, allowHost = false) {
    const selected = replacement(file)
    if (selected) return selected.required()
    if (wasmPaths.has(file)) throw new SyntaxError('Invalid or unexpected token')
    if (file.startsWith('node:')) return loadBuiltin(file)
    // 命中缓存时无需重新读取源码判断 .ts 的格式。删除缓存后才解析卷上的新内容。
    if (cache[file]) {
      const existing = cache[file]
      if (parent?.children && !parent.children.includes(existing)) parent.children.push(existing)
      return existing.exports
    }
    if (resolve.isModule(file)) {
      const links = lookup.hasHooks() || mocks.size ? new Map() : undefined
      const graph = requiredGraph(file, links)
      if (graph.asynchronous) {
        throw Object.assign(new Error('Use import() for a module with top-level await: ' + file), {
          code: 'ERR_REQUIRE_ASYNC_MODULE',
        })
      }
      function expose(namespace) {
        const value = requireView(namespace)
        if (typeScriptFile(file)) {
          const module = new Module(file, parent)
          module.filename = file
          module.paths = modulePaths(moduleDirectory(module))
          module.exports = value
          module.loaded = true
          cache[file] = module
        }
        return value
      }
      if (completed.has(file)) return expose(completed.get(file))
      if (graph.suspends) {
        if (!allowHost) {
          throw Object.assign(new Error('This require needs a supported script call site'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
        }
        return importFile(file, [], links).then(namespace => {
          if (links) requirements.set(file, graph)
          return expose(namespace)
        })
      }
      const namespace = importSync(file, [], links)
      if (links) requirements.set(file, graph)
      return expose(namespace)
    }
    if (!allowHost && plan(file)?.suspends) {
      throw Object.assign(new Error('This require needs a supported script call site'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
    }
    const module = new Module(file, parent)
    if (entry) {
      setMain(module)
      module.id = '.'
      globalThis.process.argv[1] = file
    }
    // 在执行前缓存，允许循环引用读取部分初始化的 exports。
    cache[file] = module
    function failure(error) {
      delete cache[file]
      const index = parent?.children?.indexOf(module)
      if (index >= 0) parent.children.splice(index, 1)
      // 原生加载器仅移除失败的缓存记录，已执行过的入口仍可从 process.mainModule 检查。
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
      return module.exports
    }
    try {
      const pending = module.load(file)
      return pending && plan(file)?.suspends ? pending.then(complete, failure) : complete()
    } catch (error) {
      return failure(error)
    }
  }

  const requireMethod = Module.prototype.require
  const owners = new WeakMap()
  function knownLoader(value) {
    const owner = owners.get(value)
    if (owner === null) return true
    return !!owner && Object.getPrototypeOf(owner) === Module.prototype && !Object.hasOwn(owner, 'require') &&
      Object.getOwnPropertyDescriptor(Module.prototype, 'require')?.value === requireMethod
  }
  // 在实参完成求值后检查，不能提前读取脚本定义的 getter，也不能重复执行参数表达式。
  const wrapResult = value => ({ __proto__: null, value })
  operationTarget.immediate = (indices, sync, original, adapted) => function (...args) {
    const known = indices.every(index => knownLoader(args[index]))
    const result = Reflect.apply(known ? adapted : original, this, args)
    // 同步原函数可能直接返回用户的 Promise。仅等待运行库副本，不展开用户返回的对象。
    if (!sync) return result
    return known ? Promise.resolve(result).then(wrapResult) : wrapResult(result)
  }

  function loader(dir, parent = null, filename = parent?.filename) {
    const locate = (name, loading = true) => lookup(name, dir, 'require', filename, loading)
    function requireModule(name) {
      return parent ? parent.require(name) : load(locate(name), parent)
    }
    if (hasHostCalls) alternateCall(requireModule, name => load(locate(name), parent, false, true))
    requireModule.resolve = name => {
      if (typeof name !== 'string') invalidArgumentType('request', 'of type string', name)
      const file = locate(name, false)
      if (!file.startsWith('node:') || file === name) return file
      if (name !== builtinKey(name) && !name.startsWith('node:')) return file
      const key = file.slice(5)
      return prefixOnly.has(key) ? file : key
    }
    requireModule.resolve.paths = name => {
      if (typeof name !== 'string') invalidArgumentType('request', 'of type string', name)
      if (Module.isBuiltin(name)) return null
      return /^\.{1,2}(?:\/|$)/.test(name) ? [dir] : modulePaths(dir)
    }
    requireModule.cache = cache
    requireModule.extensions = extensions
    requireModule.main = builtins.process.mainModule
    owners.set(requireModule, parent)
    return requireModule
  }

  builtins.module = Module
  builtins.process.binding = bindings(builtins, loadBuiltin)
  const loadedModules = new Set()
  const moduleLoadList = []
  builtins.process.getBuiltinModule = name => {
    if (typeof name !== 'string') invalidArgumentType('id', 'of type string', name)
    return Module.isBuiltin(name) ? loadBuiltin('node:' + builtinKey(name)) : undefined
  }
  // 直接求值沿用宿主会话的公开属性。Worker 在真正加载 CommonJS 文件时才登记主模块。
  if (builtins.worker_threads.isMainThread) builtins.process.mainModule = undefined
  const rootRequire = loader('/')
  Object.defineProperty(builtins.process, 'moduleLoadList', { enumerable: true, configurable: true, value: moduleLoadList })
  function loadEnvironment(text) {
    const env = builtins.util.parseEnv(text)
    for (const [key, value] of Object.entries(env)) builtins.process.env[key] ??= value
  }
  builtins.process.loadEnvFile = memory
    ? (name = '.env') => loadEnvironment(builtins.fs.readFileSync(name, 'utf8'))
    : hostOperation('loadEnvFile', async (name = '.env') => loadEnvironment(await builtins.fs.promises.readFile(name, 'utf8')))
  constructorNames({ Module })
  Module.Module = Module
  const lookup = moduleAPI(Module, files, builtins.url, resolve, file => cache[file] || completed.has(file) || namespaces.has(file), file => {
    plans.delete(file)
    requirements.delete(file)
  }, builtins.worker_threads.Worker)
  aliases.set(Module, 'moduleApi')
  aliases.set(Module.stripTypeScriptTypes, 'stripTypes')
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
  Module._nodeModulePaths = function (from) {
    return modulePaths(path.resolve('/', process.cwd(), from))
  }
  Module._resolveLookupPaths = function (request, parent) {
    if (Module.isBuiltin(request)) return null
    if (/^\.(?:\.|\/|$)/.test(request)) {
      return [parent?.id && parent.filename ? path.dirname(parent.filename) : '.']
    }
    // Android 没有系统 npm 安装目录。没有父模块时从当前项目的搜索路径开始。
    return parent?.paths?.length ? [...parent.paths] : Module._nodeModulePaths(process.cwd())
  }
  Module.builtinModules = Object.freeze(Object.keys(builtins).map(name => prefixOnly.has(name) ? 'node:' + name : name).sort())
  const preload = specifier => importFile(importPath(specifier, process.cwd()), [])
  installTestDiscovery(files, builtins.fs, memory, testFileAccess, preload, lookup)
  return {
    installModuleMocks() {
      let warned = false
      // 登记已有对象时不触发 getter，惰性模块只在真正读取后由 loadBuiltin 补登记。
      originals = new WeakSet()
      for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(builtins))) {
        const value = descriptor.value
        if (value && typeof value === 'object') originals.add(value)
      }
      const { getCallSites } = builtins.util
      // 延迟回调仍按发起注册的项目模块解析。栈信息不可用时沿用测试文件的基址。
      function caller() {
        let sites
        try {
          sites = getCallSites({ sourceMap: false })
        } catch (error) {
          if (error.code !== 'ERR_NOT_SUPPORTED') throw error
        }
        for (const { scriptName } of sites ?? []) {
          if (scriptName.startsWith('/') && files.has(scriptName)) return scriptName
        }
        return builtins.test.getTestContext()?.filePath
      }
      installModuleTracker((specifier, values, reuse) => {
        const parent = caller()
        const directory = parent ? path.dirname(parent) : builtins.process.cwd()
        const file = lookup(specifier, directory, 'import', parent, false)
        const address = lookup.url(file)
        const embedded = /^data:(?:text|application)\/javascript(?:;|,)/i.test(address)
        const builtin = file.startsWith('node:')
        if (builtin && !Object.hasOwn(builtins, file.slice(5))) {
          throw Object.assign(new Error('Cannot find module ' + file), { code: 'ERR_MODULE_NOT_FOUND' })
        }
        if (!embedded && !builtin) {
          if (!address.startsWith('file:') || /\.(?:node|wasm)$/.test(file)) {
            throw Object.assign(new Error('Expected a project JavaScript or JSON module'), { code: 'ERR_ACCESS_DENIED' })
          }
          if (!files.has(file)) {
            throw Object.assign(new Error('Cannot find module ' + file), { code: 'ERR_MODULE_NOT_FOUND' })
          }
        }
        if (mocks.has(address)) {
          throw Object.assign(new Error("Invalid state: Cannot mock '" + specifier + "'. The module is already mocked."),
            { code: 'ERR_INVALID_STATE' })
        }
        if (!warned) {
          warned = true
          builtins.process.emitWarning('Module mocking is an experimental feature and might change at any time', 'ExperimentalWarning')
        }
        // JSON 仍校验导入属性，替换后的命名空间与 ESM 一样仅包含指定导出。
        const esm = embedded || file.endsWith('.json') || (!builtin && resolve.isModule(file))
        const previous = cache[file]
        const named = Object.keys(values).filter(key => key !== 'default')
        let namespace
        const record = {
          required(fromImport = false) {
            if (reuse && cache[file]) return cache[file].exports
            let result = Object.hasOwn(values, 'default') ? values.default : {}
            if (named.length && (result === null || typeof result !== 'object')) {
              throw new Error('Cannot create mock because named exports cannot be applied to the provided default export.')
            }
            // 显式传回内置原对象时，在副本定义具名导出，不写回原件或读取其访问器。
            if (named.length && originals.has(result)) {
              const descriptors = Object.getOwnPropertyDescriptors(result)
              for (const key of named) delete descriptors[key]
              result = Object.create(Object.getPrototypeOf(result), descriptors)
            }
            for (const key of named) {
              Object.defineProperty(result, key, { value: values[key], enumerable: true, writable: true, configurable: true })
            }
            // Node 的 CJS 翻译器在 import 时也发布 CommonJS 缓存项，未启用复用的 require 不读取它。
            if (reuse || (fromImport && !builtin)) {
              const module = new Module(file)
              module.filename = file
              module.exports = result
              module.loaded = true
              cache[file] = module
            }
            return result
          },
          imported() {
            if (reuse && namespace) return namespace
            const target = newNamespace()
            if (!esm) target.default = target['module.exports'] = record.required(true)
            for (const key of Object.keys(values)) {
              if (esm || key !== 'default') target[key] = values[key]
            }
            const view = freezeNamespace(target)
            if (reuse) namespace = view
            return view
          },
        }
        delete cache[file]
        mocks.set(address, record)
        return () => {
          if (mocks.get(address) !== record) return
          mocks.delete(address)
          if (previous) cache[file] = previous
          else delete cache[file]
        }
      })
    },
    require: rootRequire,
    preload,
    runData: address => importFile(importPath(address, '/'), [], undefined, true),
    prepare: source => prepare(source, '/', false, globalKind),
    execute: (source, host) => executeModule(source, context('/entry.mjs', {}), true, host),
  }
}
