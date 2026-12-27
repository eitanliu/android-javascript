import path from 'path-browserify'
import { percentDecodeString } from 'whatwg-url'
import { canonical, modulePaths } from './resolver'
import { stripTypeScriptTypes, typeScriptFile, typeScriptLoader } from './module-types'
import { detectsModule, moduleRequirements } from './esm'
import { hookWorker } from './module-register'
import { invalidArgumentType } from './platform-operations'

function invalid(code, message) {
  throw Object.assign(new TypeError(message), { code })
}

function unsupportedResolve(name, parent) {
  invalid('ERR_UNSUPPORTED_RESOLVE_REQUEST', 'Failed to resolve module specifier "' + name + '" from "' +
    parent + '": Invalid relative URL or base scheme is not hierarchical.')
}

function nearest(files, directory) {
  for (let dir = directory; path.basename(dir) !== 'node_modules'; dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'package.json')
    if (files.has(manifest)) return manifest
    if (dir === '/') break
  }
}

function packageName(specifier, parent, url) {
  const parts = specifier.split('/')
  const scoped = specifier.startsWith('@')
  const name = parts.slice(0, scoped ? 2 : 1).join('/')
  if ((scoped && parts.length < 2) || /^\.|%|\\/.test(name)) {
    invalid('ERR_INVALID_MODULE_SPECIFIER', 'Invalid module "' + specifier +
      '" is not a valid package name imported from ' + url.fileURLToPath(parent))
  }
  return name
}

function manifestData(files, filename) {
  try {
    return JSON.parse(files.get(filename))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw Object.assign(new Error('Invalid package config ' + filename + '.'), { code: 'ERR_INVALID_PACKAGE_CONFIG' })
  }
}

function directoryExists(files, file) {
  if (file === '/') return true
  if (files.directory) return files.directory(file)
  for (const key of files.keys()) if (key.startsWith(file + '/')) return true
  return false
}

function fileTarget(target, url) {
  if (/%2f|%5c/i.test(target.pathname)) {
    invalid('ERR_INVALID_MODULE_SPECIFIER', 'Invalid module "' + target.pathname + '" must not include encoded separators')
  }
  return url.fileURLToPath(target)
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
    if (!arguments.length) invalid('ERR_MISSING_ARGS', 'The "specifier" argument must be specified')
    let name
    try {
      name = `${specifier}`
    } catch {
      invalidArgumentType('specifier', 'of type string', specifier)
    }
    if (typeof base !== 'string' && !(base instanceof URL)) invalidArgumentType('base', 'of type string', base)
    const parent = String(base).startsWith('/') ? url.pathToFileURL(base) : new URL(base)
    if (name && !/^[./]/.test(name) && !URL.canParse(name)) {
      const pkg = packageName(name, parent, url)
      if (parent.protocol !== 'file:') invalid('ERR_INVALID_URL', 'Invalid URL')
      const dir = canonical(url.fileURLToPath(new URL('.', parent)))
      const own = nearest(files, dir)
      if (own) {
        const manifest = manifestData(files, own)
        if (manifest?.name === pkg && manifest.exports != null) return own
      }
      for (const root of modulePaths(dir)) {
        // 裸包名只定位包根，子路径和 exports 不参与选择，清单文件本身也可能不存在。
        const folder = path.join(root, pkg)
        const manifest = path.join(folder, 'package.json')
        if (files.has(manifest) || directoryExists(files, folder)) return manifest
      }
      throw Object.assign(new Error("Cannot find package '" + pkg + "' imported from " + url.fileURLToPath(parent)),
        { code: 'ERR_MODULE_NOT_FOUND' })
    } else {
      if (name.startsWith('.') && !/^\.{1,2}(?:\/|$)/.test(name)) packageName(name, parent, url)
      if (!name && parent.protocol === 'file:') {
        throw Object.assign(new Error('Cannot find module ' + name), { code: 'ERR_MODULE_NOT_FOUND' })
      }
      let target
      try {
        target = new URL(name, parent)
      } catch {
        unsupportedResolve(name, parent)
      }
      if (target.protocol !== 'file:') invalid('ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file')
      const location = fileTarget(target, url)
      const file = canonical(location)
      if (files.has(file) || directoryExists(files, file)) {
        // 末尾斜杠指向目录自身，否则从文件路径的父目录开始寻找最近的清单。
        const start = location.endsWith('/') ? file : path.dirname(files.real?.(file) ?? file)
        const manifest = nearest(files, start)
        if (manifest) manifestData(files, manifest)
        return manifest
      }
      throw Object.assign(new Error("Cannot find module '" + location + "' imported from " +
        (parent.protocol === 'file:' ? url.fileURLToPath(parent) : parent.href)), { code: 'ERR_MODULE_NOT_FOUND' })
    }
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
    if (resolve && typeof resolve !== 'function') invalidArgumentType('hooks.resolve', 'of type function', resolve)
    if (load && typeof load !== 'function') invalidArgumentType('hooks.load', 'of type function', load)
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
  const toURL = file => virtual.get(file) ?? (/^(?:node|data):/.test(file) ? file : url.pathToFileURL(file).href)
  const toFile = name => name.startsWith('file:') ? url.fileURLToPath(name) : name
  function format(file) {
    if (file.startsWith('node:')) return 'builtin'
    if (file.endsWith('.json')) return 'json'
    if (typeScriptFile(file)) return resolve.typeScriptFormat(file)
    return isModule(file) ? 'module' : 'commonjs'
  }
  // data: 的缓存键包含规范化 URL 和导入类型，不与项目文件或另一种导入类型混用。
  function virtualFile(address, attributes) {
    let key = encodeURIComponent(address)
    if (address.startsWith('data:') && attributes && Object.hasOwn(attributes, 'type')) {
      key += '/' + encodeURIComponent(attributes.type)
    }
    return '/@hooks//' + key + '.js'
  }
  function dataFile(name, attributes, loading = true) {
    const address = new URL(name).href
    // import.meta.resolve 仅返回规范化地址。实际加载通过校验后才保留映射。
    if (!loading) return address
    const file = virtualFile(address, attributes)
    if (!cached(file)) {
      const record = dataModule(address, attributes)
      sources.set(file, normalizeSource(address, {}, record))
      virtual.set(file, address)
    }
    return file
  }
  function lookup(name, dir, mode, parent, loading = true, visited, attributes) {
    if (!hooks.length) {
      if (mode === 'import' && name.startsWith('data:')) return dataFile(name, attributes, loading)
      const origin = virtual.get(parent)
      if (mode === 'import' && origin?.startsWith('data:') && !name.startsWith('file:') &&
          !name.startsWith('node:') && !Module.isBuiltin(name)) {
        invalid('ERR_UNSUPPORTED_RESOLVE_REQUEST', 'Failed to resolve module specifier "' + name + '" from "' +
          origin + '": Invalid relative URL or base scheme is not hierarchical.')
      }
      const file = resolve(mode === 'import' ? toFile(name) : name, dir, mode, parent, loading)
      if (loading && !cached(file) && sources.delete(file)) invalidate(file)
      return file
    }
    const context = {
      parentURL: toURL(parent || path.join(dir, 'entry.cjs')),
      conditions: mode === 'import' ? ['node', mode, 'module-sync'] : [mode, 'node', 'module-sync'],
      importAttributes: mode === 'import' ? Object.assign(Object.create(null), attributes) : undefined,
    }
    const resolved = chain(hooks.slice(), 'resolve', name, context, (specifier, options) => {
      if (mode === 'import' && (specifier.startsWith('data:') || options.parentURL?.startsWith('data:'))) {
        return defaultResolve(specifier, options)
      }
      const directory = options.parentURL.startsWith('file:') ? path.dirname(toFile(options.parentURL)) : dir
      const target = resolve(toFile(specifier), directory, mode, parent, loading)
      return { url: toURL(target), format: format(target) }
    })
    if (typeof resolved.url !== 'string') invalid('ERR_INVALID_RETURN_PROPERTY_VALUE', 'Expected a URL')
    const builtin = resolved.url.startsWith('node:')
    const importAttributes = resolved.importAttributes ?? context.importAttributes
    // 实际项目路径均已规范化，不会含连续分隔符。保留虚拟模块的独立缓存键。
    const file = builtin ? resolve(resolved.url, dir, mode, parent, loading) : resolved.url.startsWith('file:')
      ? canonical(toFile(resolved.url)) : virtualFile(resolved.url, importAttributes)
    if (!builtin && !resolved.url.startsWith('file:')) virtual.set(file, resolved.url)
    if (!loading || cached(file) || visited?.has(file)) return file
    if (!hooks.some(hook => hook.load) && !virtual.has(file) && !sources.has(file) && resolved.format === format(file)) {
      if (!builtin && !files.has(file)) {
        const code = mode === 'import' ? 'ERR_MODULE_NOT_FOUND' : 'MODULE_NOT_FOUND'
        throw Object.assign(new Error('Cannot find module ' + file), { code })
      }
      return file
    }
    const data = loadSource(resolved.url, { ...context, importAttributes, format: resolved.format })
    if (!builtin) {
      sources.set(file, data)
      invalidate(file)
    }
    return file
  }
  function loadSource(address, context) {
    const result = chain(hooks.slice(), 'load', address, context, (target, options) => {
      if (target.startsWith('data:') && options.conditions?.includes('import')) return defaultLoad(target, options)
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
    if (ArrayBuffer.isView(source) || source instanceof ArrayBuffer) {
      const json = address.startsWith('data:') && (result.format ?? context.format) === 'json'
      source = new TextDecoder('utf-8', { ignoreBOM: json }).decode(source)
    }
    if (typeof source !== 'string') invalid('ERR_INVALID_RETURN_PROPERTY_VALUE', 'Expected module source')
    // 同步钩子先看到原文，由最终加载格式决定是否需要擦除。
    let kind = result.format ?? context.format
    if (kind === 'typescript' || kind === 'commonjs-typescript' || kind === 'module-typescript') {
      source = compile(toFile(address), source)
      kind = kind === 'module-typescript' || kind === 'typescript' && detectsModule(source) ? 'module' : 'commonjs'
    }
    return { source, format: kind }
  }

  function dataModule(address, attributes = Object.create(null)) {
    const body = address.slice(5).split('#', 1)[0]
    const comma = body.indexOf(',')
    if (comma < 0) invalid('ERR_INVALID_URL', 'Invalid URL')
    const metadata = body.slice(0, comma)
    const mime = metadata.split(';', 1)[0] || null
    const json = mime === 'application/json'
    if (!json && !/^(?:text|application)\/javascript$/i.test(mime)) {
      throw Object.assign(new RangeError('Unknown module format: ' + mime + ' for URL ' + address), {
        code: 'ERR_UNKNOWN_MODULE_FORMAT',
      })
    }
    const unsupported = Object.keys(attributes).find(key => key !== 'type') ??
      (attributes.type !== undefined && attributes.type !== 'json' ? 'type' : undefined)
    if (unsupported !== undefined) {
      invalid('ERR_IMPORT_ATTRIBUTE_UNSUPPORTED', 'Import attribute "' + unsupported + '" with value "' +
        attributes[unsupported] + '" is not supported in ' + address)
    }
    if (json && attributes.type !== 'json') {
      invalid('ERR_IMPORT_ATTRIBUTE_MISSING', 'Module "' + address + '" needs an import attribute of "type: json"')
    }
    if (!json && attributes.type === 'json') {
      invalid('ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE', 'Module "' + address + '" is not of type "json"')
    }
    const content = body.slice(comma + 1)
    const bytes = json ? Buffer.from(percentDecodeString(content)) : Buffer.from(decodeURIComponent(content))
    const source = /;base64$/i.test(metadata) ? Buffer.from(bytes.toString(), 'base64') : bytes
    return { format: json ? 'json' : 'module', responseURL: address, source }
  }

  // 只有内存卷或导入的项目文件表参与解析。默认加载绝不把钩子给出的路径交给宿主文件端口。
  function defaultResolve(name, context) {
    const parent = context.parentURL ?? 'data:'
    if (name.startsWith('data:')) return { url: new URL(name).href, format: undefined }
    if (/^[a-z][\w+.-]*:/i.test(name) && !/^(?:node|file):/.test(name)) {
      return { url: new URL(name).href }
    }
    if (!parent.startsWith('file:') && !name.startsWith('file:') && !Module.isBuiltin(name)) {
      unsupportedResolve(name, parent)
    }
    const origin = parent.startsWith('file:') ? toFile(parent) : '/entry.mjs'
    try {
      const file = resolve(toFile(name), origin.endsWith('/') ? origin : path.dirname(origin), 'import', origin)
      return { url: toURL(file), format: format(file) }
    } catch (error) {
      if (error.code === 'MODULE_NOT_FOUND') error.code = 'ERR_MODULE_NOT_FOUND'
      throw error
    }
  }
  function defaultLoad(address, context) {
    if (address.startsWith('node:')) return { format: 'builtin', source: null }
    if (address.startsWith('data:')) return dataModule(address, context.importAttributes)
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
      for (const { name: dependency, attributes } of moduleRequirements(record.source).dependencies) {
        const child = defaultResolve(dependency, { parentURL: target.url })
        child.importAttributes = attributes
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
    const input = { specifier: `${specifier}`, parentURL: `${parentURL ?? 'data:'}`, data: options?.data, records: [] }
    const transfer = options?.transferList
    if (transfer != null && typeof transfer !== 'object') {
      invalid('ERR_INVALID_ARG_TYPE', 'Optional transferList argument must be an iterable')
    }
    try {
      // 本地加载器入口使用 ESM 的精确文件路径，不自动补后缀或使用目录的 index 文件。
      let entryName = input.specifier
      if (entryName.startsWith('file:') || input.parentURL.startsWith('file:') && /^(?:\/|\.{1,2}(?:\/|$))/.test(entryName)) {
        const target = entryName.startsWith('file:') ? new URL(entryName) : new URL(entryName, input.parentURL)
        const file = canonical(fileTarget(target, url))
        if (!files.has(file)) {
          if (directoryExists(files, file)) {
            throw Object.assign(new Error("Directory import '" + file + "' is not supported"), { code: 'ERR_UNSUPPORTED_DIR_IMPORT' })
          }
          throw Object.assign(new Error('Cannot find module ' + file), { code: 'ERR_MODULE_NOT_FOUND' })
        }
        entryName = target.href
      } else if (input.parentURL.startsWith('file:') && !URL.canParse(entryName)) {
        if (!entryName) throw Object.assign(new Error('Cannot find module ' + entryName), { code: 'ERR_MODULE_NOT_FOUND' })
        packageName(entryName, input.parentURL, url)
      }
      const entry = defaultResolve(entryName, input)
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
      pending = remote('register', input, undefined, transfer)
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
      importAttributes: Object.assign(Object.create(null), attributes),
    }
    const synchronous = hooks.slice()
    const invoke = (action, value, options) => chain(synchronous, action, value, options,
      (input, fields) => remote(action, input, fields))
    const result = await invoke('resolve', String(name), context)
    if (typeof result?.url !== 'string') invalid('ERR_INVALID_RETURN_PROPERTY_VALUE', 'Expected a URL')
    const address = new URL(result.url).href
    const builtin = address.startsWith('node:')
    const file = builtin ? resolve(address, directory, 'import') : address.startsWith('file:')
      ? canonical(toFile(address)) : virtualFile(address, result.importAttributes ?? context.importAttributes)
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
  lookup.dataFile = dataFile
  lookup.isData = file => virtual.get(file)?.startsWith('data:')
  lookup.isDataJson = file => lookup.isData(file) && sources.get(file)?.format === 'json'
  lookup.hasSource = file => sources.has(file)
  lookup.hasHooks = () => hooks.length > 0
  lookup.customWrapper = () => wrap !== defaultWrap || wrapper[0] !== prefix || wrapper[1] !== suffix
  return lookup
}
