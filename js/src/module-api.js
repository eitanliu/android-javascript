import path from 'path-browserify'
import { canonical, modulePaths } from './resolver'
import { stripTypeScriptTypes, typeScriptFile, typeScriptLoader } from './module-types'
import { detectsModule, moduleRequirements } from './esm'
import { hookWorker } from './module-register'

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

export function moduleAPI(Module, files, url, resolve, cached, invalidate, Worker) {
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
      if (mode === 'import' && name.startsWith('data:')) {
        // 用与加载钩子相同的虚拟文件命名空间保留 URL 身份，不把源码映射到宿主目录。
        const address = new URL(name).href
        const file = '/@hooks//' + encodeURIComponent(address) + '.js'
        virtual.set(file, address)
        if (loading && !sources.has(file)) sources.set(file, { format: 'module', source: dataModule(address) })
        return file
      }
      const origin = virtual.get(parent)
      if (mode === 'import' && origin?.startsWith('data:') && !name.startsWith('file:') &&
          !name.startsWith('node:') && !Module.isBuiltin(name)) {
        invalid('ERR_UNSUPPORTED_RESOLVE_REQUEST', 'Failed to resolve module specifier "' + name + '" from "' +
          origin + '": Invalid relative URL or base scheme is not hierarchical.')
      }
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
    return normalizeSource(address, context, result)
  }
  function normalizeSource(address, context, result) {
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

  function dataModule(address) {
    const { pathname } = new URL(address)
    const comma = pathname.indexOf(',')
    const metadata = pathname.slice(0, comma)
    if (/^application\/json(?:;|$)/i.test(metadata)) {
      invalid('ERR_IMPORT_ATTRIBUTE_MISSING', 'Module "' + address + '" needs an import attribute of "type: json"')
    }
    if (comma < 0 || !/^(?:text|application)\/javascript(?:;|$)/i.test(metadata)) {
      const mime = comma < 0 ? null : metadata.split(';')[0] || null
      throw Object.assign(new RangeError('Unknown module format: ' + mime + ' for URL ' + address), {
        code: 'ERR_UNKNOWN_MODULE_FORMAT',
      })
    }
    const text = decodeURIComponent(pathname.slice(comma + 1))
    return /;base64$/i.test(metadata) ? Buffer.from(text, 'base64').toString() : text
  }

  // 只有内存卷或导入的项目文件表参与解析。默认加载绝不把钩子给出的路径交给宿主文件端口。
  function defaultResolve(name, context) {
    const parent = context.parentURL ?? 'data:'
    if (name.startsWith('data:')) return { url: new URL(name).href, format: 'module' }
    if (/^[a-z][\w+.-]*:/i.test(name) && !/^(?:node|file):/.test(name)) {
      return { url: new URL(name).href }
    }
    if (!parent.startsWith('file:') && !name.startsWith('file:') && !Module.isBuiltin(name)) {
      invalid('ERR_UNSUPPORTED_RESOLVE_REQUEST', 'Cannot resolve ' + name + ' from ' + parent)
    }
    const origin = parent.startsWith('file:') ? toFile(parent) : '/entry.mjs'
    try {
      const file = resolve(toFile(name), path.dirname(origin), 'import', origin)
      return { url: toURL(file), format: format(file) }
    } catch (error) {
      if (error.code === 'MODULE_NOT_FOUND') error.code = 'ERR_MODULE_NOT_FOUND'
      throw error
    }
  }
  function defaultLoad(address, context) {
    if (address.startsWith('node:')) return { format: 'builtin', source: null }
    if (address.startsWith('data:')) return { format: 'module', source: dataModule(address) }
    if (!address.startsWith('file:')) {
      throw Object.assign(new Error('Unsupported URL ' + address), { code: 'ERR_UNSUPPORTED_ESM_URL_SCHEME' })
    }
    const file = canonical(toFile(address))
    const source = read(file)
    if (source === undefined) {
      throw Object.assign(new Error('Cannot find module ' + file), { code: 'ERR_MODULE_NOT_FOUND' })
    }
    return { format: context.format ?? format(file), source }
  }

  // 只将注册模块及其静态源码依赖传入独立 Worker。挂钩模块的私有全局变量和初始化数据留在子会话。
  function hookSources(entry) {
    const records = new Map()
    function visit(target) {
      if (records.has(target.url) || target.format === 'builtin') return
      const result = normalizeSource(target.url, target, defaultLoad(target.url, target))
      const record = { ...result, url: target.url, links: [] }
      records.set(target.url, record)
      if (result.format !== 'module') return
      for (const dependency of moduleRequirements(record.source).dependencies) {
        const child = defaultResolve(dependency, { parentURL: target.url })
        record.links.push([dependency, child.url])
        visit(child)
      }
    }
    visit(entry)
    return [...records.values()]
  }

  let remote
  const registrations = new Set()
  const loading = new Map()
  Module.register = function register(specifier, parentURL = 'data:', options) {
    if (parentURL && typeof parentURL === 'object' && !(parentURL instanceof URL)) {
      options = parentURL
      parentURL = options.parentURL ?? 'data:'
    }
    const input = { specifier: String(specifier), parentURL: String(parentURL), data: options?.data, records: [] }
    try {
      const entry = defaultResolve(input.specifier, input)
      input.records = hookSources(entry)
      input.address = entry.url
    } catch (error) {
      // 已有钩子可以自行解析此名称或提供虚拟模块，最终由子会话中的链决定是否失败。
      if (!remote) throw error
    }
    const first = !remote
    remote ??= hookWorker(Worker, (action, input, context) => {
      if (action === 'resolve') return defaultResolve(input, context)
      if (action !== 'load') invalid('ERR_INVALID_ARG_VALUE', 'Unknown loader operation')
      const value = defaultLoad(input, context)
      if (typeof value.source === 'string') value.source = new TextEncoder().encode(value.source)
      return value
    })
    // 系统端口不能同步等待另一会话。register 返回 undefined，由下一次异步导入等待初始化和接收错误。
    let pending
    try {
      pending = remote('register', input, undefined, options?.transferList)
    } catch (error) {
      // 首条消息无法克隆时，还没有已安装的钩子，不保留空闲 Worker。
      if (first) {
        remote.terminate(error)
        remote = undefined
      }
      throw error
    }
    registrations.add(pending)
    pending.then(() => registrations.delete(pending), () => {})
    lookup.async = importWithHooks
  }

  async function importWithHooks(name, directory, parent, attributes) {
    for (const registration of registrations) {
      try {
        await registration
      } finally {
        registrations.delete(registration)
      }
    }
    const context = {
      parentURL: toURL(parent || path.join(directory, 'entry.mjs')),
      conditions: ['node', 'import', 'module-sync'],
      importAttributes: attributes ?? {},
    }
    const synchronous = hooks.slice()
    const invoke = (action, value, options) => chain(synchronous, action, value, options,
      (input, fields) => remote(action, input, fields))
    const result = await invoke('resolve', String(name), context)
    if (typeof result?.url !== 'string') invalid('ERR_INVALID_RETURN_PROPERTY_VALUE', 'Expected a URL')
    const address = new URL(result.url).href
    const builtin = address.startsWith('node:')
    const file = builtin ? resolve(address, directory, 'import') : address.startsWith('file:')
      ? canonical(toFile(address)) : '/@hooks//' + encodeURIComponent(address) + '.js'
    if (!builtin && !address.startsWith('file:')) virtual.set(file, address)
    if (cached(file)) return file
    if (loading.has(file)) return loading.get(file)
    const options = { format: result.format, importAttributes: result.importAttributes ?? context.importAttributes }
    const job = Promise.resolve().then(async () => {
      const loaded = await invoke('load', address, options)
      if (!builtin) {
        const record = normalizeSource(address, options, loaded)
        if (!['module', 'commonjs', 'json'].includes(record.format)) {
          invalid('ERR_UNKNOWN_MODULE_FORMAT', 'Unknown format for ' + address)
        }
        sources.set(file, record)
        invalidate(file)
      }
      return file
    })
    loading.set(file, job)
    try {
      return await job
    } finally {
      loading.delete(file)
    }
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
  lookup.hasSource = file => sources.has(file)
  lookup.hasHooks = () => hooks.length > 0
  lookup.customWrapper = () => wrap !== defaultWrap || wrapper[0] !== prefix || wrapper[1] !== suffix
  return lookup
}
