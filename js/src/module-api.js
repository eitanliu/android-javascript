import path from 'path-browserify'
import { canonical, modulePaths } from './resolver'
import { stripTypeScriptTypes, typeScriptFile, typeScriptLoader } from './module-types'
import { detectsModule } from './esm'

function invalid(code, message) {
  throw Object.assign(new TypeError(message), { code })
}

function nearest(files, directory) {
  for (let dir = directory; path.basename(dir) !== 'node_modules'; dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'package.json')
    if (files.has(manifest)) return manifest
    if (dir === '/') break
  }
}

function chain(hooks, key, value, context, fallback) {
  function invoke(index, input, options) {
    while (index >= 0 && !hooks[index][key]) index--
    if (index < 0) return fallback(input, options)
    let delegated = false
    const callback = hooks[index][key]
    const result = callback(input, options, (next, extra) => {
      delegated = true
      return invoke(index - 1, next, { ...options, ...extra })
    })
    if (!result || typeof result !== 'object' || (!delegated && result.shortCircuit !== true)) {
      invalid('ERR_INVALID_RETURN_PROPERTY_VALUE', 'Expected shortCircuit or a call to the next hook')
    }
    return result
  }
  return invoke(hooks.length - 1, value, context)
}

export function moduleAPI(Module, files, url, resolve, cached, invalidate) {
  const prefix = '(function (exports, require, module, __filename, __dirname) { '
  const suffix = '\n});'
  let wrapper = [prefix, suffix]
  const defaultWrap = function wrap(script) {
    return wrapper[0] + script + wrapper[1]
  }
  let wrap = defaultWrap
  Object.defineProperties(Module, {
    wrap: { get: () => wrap, set: value => { wrap = value } },
    wrapper: { get: () => wrapper, set: value => { wrapper = value } },
  })
  Module.globalPaths = []
  Module.stripTypeScriptTypes = stripTypeScriptTypes
  Module.constants = Object.freeze({
    __proto__: null,
    compileCacheStatus: Object.freeze({
      __proto__: null,
      FAILED: 0,
      ENABLED: 1,
      ALREADY_ENABLED: 2,
      DISABLED: 3,
    }),
  })
  // 系统引擎没有生成或导入 V8 编译缓存的接口。复用 Node 的禁用状态，并保留参数校验。
  Module.enableCompileCache = function enableCompileCache(options) {
    const directory = options !== null && typeof options === 'object' ? options.directory : options
    if (directory !== undefined && typeof directory !== 'string') invalid('ERR_INVALID_ARG_TYPE', 'cacheDir should be a string')
    return {
      status: Module.constants.compileCacheStatus.DISABLED,
      message: process.env.NODE_DISABLE_COMPILE_CACHE === '1'
        ? 'Disabled by NODE_DISABLE_COMPILE_CACHE' : 'Code caching is unavailable in the system engine',
    }
  }
  Module.getCompileCacheDir = function getCompileCacheDir() {
    return undefined
  }
  Module.flushCompileCache = function flushCompileCache() {
    // 没有已启用的缓存时，Node 直接完成，不会创建目录。
  }
  Module.findPackageJSON = function findPackageJSON(specifier, base = 'data:') {
    if (!arguments.length) invalid('ERR_MISSING_ARGS', 'The specifier argument must be specified')
    if (typeof base !== 'string' && !(base instanceof URL)) invalid('ERR_INVALID_ARG_TYPE', 'Expected a path or URL')
    const parent = String(base).startsWith('/') ? url.pathToFileURL(base) : new URL(base)
    const name = String(specifier)
    if (!/^(?:\.{0,2}\/|\.{1,2}$|[a-z][\w+.-]*:)/i.test(name)) {
      if (parent.protocol !== 'file:') invalid('ERR_INVALID_URL', 'Invalid URL')
      const dir = path.dirname(url.fileURLToPath(parent))
      const pkg = name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/')
      const own = nearest(files, dir)
      if (own) {
        const manifest = JSON.parse(files.get(own))
        if (manifest.name === pkg && manifest.exports != null) return own
      }
      for (const root of modulePaths(dir)) {
        const manifest = path.join(root, pkg, 'package.json')
        if (files.has(manifest)) return manifest
      }
    } else {
      let target
      try {
        target = new URL(name, parent)
      } catch {
        invalid('ERR_UNSUPPORTED_RESOLVE_REQUEST', 'Cannot resolve ' + name)
      }
      if (target.protocol !== 'file:') invalid('ERR_INVALID_URL_SCHEME', 'Expected a file URL')
      const file = url.fileURLToPath(target).replace(/\/$/, '') || '/'
      if (files.has(file)) return nearest(files, path.dirname(files.real?.(file) ?? file))
      if (file === '/' || (files.directory?.(file) ?? Array.from(files.keys()).some(key => key.startsWith(file + '/')))) {
        return nearest(files, file)
      }
    }
    throw Object.assign(new Error('Cannot find module ' + name), { code: 'ERR_MODULE_NOT_FOUND' })
  }

  const hooks = []
  class ModuleHooks {
    constructor(resolve, load) {
      this.resolve = resolve
      this.load = load
    }

    deregister() {
      const index = hooks.indexOf(this)
      if (index >= 0) hooks.splice(index, 1)
    }
  }
  Module.registerHooks = function registerHooks({ resolve, load }) {
    for (const hook of [resolve, load]) {
      if (hook !== undefined && typeof hook !== 'function') invalid('ERR_INVALID_ARG_TYPE', 'Expected a hook function')
    }
    const entry = new ModuleHooks(resolve, load)
    hooks.push(entry)
    return entry
  }
  // 改写后的内容仅供本加载器编译，不能写回项目文件或污染其它会话。
  const sources = new Map()
  const read = files.get.bind(files)
  const isModule = resolve.isModule
  const compile = typeScriptLoader()
  function moduleText(file) {
    const source = read(file)
    return typeScriptFile(file) ? compile(file, source) : source
  }
  files.get = file => sources.get(file)?.source ?? moduleText(file)
  resolve.isModule = file => sources.has(file) ? sources.get(file).format === 'module' : isModule(file)
  const virtual = new Map()
  const toURL = file => virtual.get(file) ?? (file.startsWith('node:') ? file : url.pathToFileURL(file).href)
  const toFile = name => name.startsWith('file:') ? url.fileURLToPath(name) : name
  function format(file) {
    if (file.startsWith('node:')) return 'builtin'
    if (file.endsWith('.json')) return 'json'
    if (typeScriptFile(file)) return resolve.typeScriptFormat(file)
    return isModule(file) ? 'module' : 'commonjs'
  }
  function lookup(name, dir, mode, parent, loading = true, visited) {
    if (!hooks.length) {
      const file = resolve(mode === 'import' ? toFile(name) : name, dir, mode, parent)
      if (loading && !cached(file) && sources.delete(file)) invalidate(file)
      return file
    }
    const context = {
      parentURL: toURL(parent || path.join(dir, 'entry.cjs')),
      conditions: mode === 'import' ? ['node', mode, 'module-sync'] : [mode, 'node', 'module-sync'],
      importAttributes: mode === 'import' ? Object.create(null) : undefined,
    }
    const resolved = chain(hooks.slice(), 'resolve', name, context, (specifier, options) => {
      const directory = options.parentURL.startsWith('file:') ? path.dirname(toFile(options.parentURL)) : dir
      const target = resolve(toFile(specifier), directory, mode, parent)
      return { url: toURL(target), format: format(target) }
    })
    if (typeof resolved.url !== 'string') invalid('ERR_INVALID_RETURN_PROPERTY_VALUE', 'Expected a URL')
    const builtin = resolved.url.startsWith('node:')
    // 实际项目路径均已规范化，不会含连续分隔符。保留虚拟模块的独立缓存键。
    const file = builtin ? resolve(resolved.url, dir, mode) : resolved.url.startsWith('file:')
      ? canonical(toFile(resolved.url)) : '/@hooks//' + encodeURIComponent(resolved.url) + '.js'
    if (!builtin && !resolved.url.startsWith('file:')) virtual.set(file, resolved.url)
    if (!loading || cached(file) || visited?.has(file)) return file
    if (!hooks.some(hook => hook.load) && !virtual.has(file) && !sources.has(file) && resolved.format === format(file)) {
      if (!builtin && !files.has(file)) {
        throw Object.assign(new Error('Cannot find module ' + file), { code: 'MODULE_NOT_FOUND' })
      }
      return file
    }
    const data = loadSource(resolved.url, { ...context, format: resolved.format })
    if (!builtin) {
      sources.set(file, data)
      invalidate(file)
    }
    return file
  }
  function loadSource(address, context) {
    const result = chain(hooks.slice(), 'load', address, context, (target, options) => {
      if (!target.startsWith('file:') && !target.startsWith('node:')) {
        throw Object.assign(new Error('Unsupported URL ' + target), { code: 'ERR_UNSUPPORTED_ESM_URL_SCHEME' })
      }
      const sourceFile = toFile(target)
      return {
        format: options.format ?? format(sourceFile),
        source: sourceFile.startsWith('node:') ? null : read(sourceFile),
      }
    })
    if (address.startsWith('node:')) return
    let source = result.source
    if (ArrayBuffer.isView(source) || source instanceof ArrayBuffer) source = new TextDecoder().decode(source)
    if (typeof source !== 'string') invalid('ERR_INVALID_RETURN_PROPERTY_VALUE', 'Expected module source')
    // 同步钩子先看到原文，由最终加载格式决定是否需要擦除。
    let kind = result.format ?? context.format
    if (kind === 'typescript' || kind === 'commonjs-typescript' || kind === 'module-typescript') {
      source = compile(toFile(address), source)
      kind = kind === 'module-typescript' || kind === 'typescript' && detectsModule(source) ? 'module' : 'commonjs'
    }
    return { source, format: kind }
  }
  // 直接调用实例 load 不经过 resolve，也不能污染普通 require 的源码缓存。
  lookup.manualSource = file => {
    if (!hooks.some(hook => hook.load)) return moduleText(file)
    return loadSource(toURL(file), {
      format: file.endsWith('.js') ? undefined : format(file),
      conditions: ['require', 'node', 'module-sync'],
      importAttributes: undefined,
    }).source
  }
  lookup.url = toURL
  lookup.hasHooks = () => hooks.length > 0
  lookup.customWrapper = () => wrap !== defaultWrap || wrapper[0] !== prefix || wrapper[1] !== suffix
  return lookup
}
