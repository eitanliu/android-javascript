import path from 'path-browserify'
import { canonical, resolver, builtinKey, modulePaths } from './resolver'
import { compileCommonJs, executeModule } from './esm'
import { registerMap } from './source-maps'
import { bindings } from './bindings'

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

export function createLoader(sources, builtins, memory) {
  const files = moduleFiles(sources, memory ? builtins.fs : null)
  const cache = Object.create(null)
  const namespaces = new Map()
  let main
  const resolve = resolver(files, builtins)

  function context(file, namespace, chain = []) {
    const dir = path.dirname(file)
    function resolveImport(name) {
      const specifier = String(name)
      return resolve(specifier.startsWith('file:') ? builtins.url.fileURLToPath(specifier) : specifier, dir, 'import')
    }
    function publish(key, get) {
      Object.defineProperty(namespace, key, { get, enumerable: true })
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
        await executeModule(files.get(file), context(file, namespace, [...chain, file]))
      } else {
        const value = load(file, null)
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
      const compile = compileCommonJs(
        source.replace(/^#![^\n]*/, '') + '\n//# sourceURL=' + encodeURI(file),
        context(file, {}),
      )
      compile.call(this.exports, this.exports, this.require, this, file, path.dirname(file))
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
      return load(file, null, true)
    }
  }

  const extensions = Object.create(null)
  extensions['.js'] = (module, file) => module._compile(files.get(file), file)
  extensions['.json'] = (module, file) => {
    module.exports = JSON.parse(files.get(file))
  }

  function load(file, parent, entry = false) {
    if (file.startsWith('node:')) {
      loadedModules.add('NativeModule ' + file.slice(5))
      return builtins[file.slice(5)]
    }
    if (resolve.isModule(file)) {
      throw Object.assign(new Error('Use import() to load ' + file), { code: 'ERR_REQUIRE_ESM' })
    }
    if (cache[file]) {
      const existing = cache[file]
      if (parent && !parent.children.includes(existing)) parent.children.push(existing)
      if (entry) main = existing
      return existing.exports
    }
    const module = new Module(file, parent)
    if (parent) parent.children.push(module)
    if (entry) {
      main = module
      module.id = '.'
      globalThis.process.argv[1] = file
    }
    // 在执行前缓存，允许循环引用读取部分初始化的 exports。
    cache[file] = module
    try {
      const extension = path.extname(file)
      if (extension === '.node') {
        throw new Error('Unsupported CommonJS extension: ' + extension)
      }
      const compile = extensions[extension] ?? extensions['.js']
      compile(module, file)
      module.loaded = true
      return module.exports
    } catch (error) {
      delete cache[file]
      if (parent) parent.children = parent.children.filter(child => child !== module)
      if (main === module) main = undefined
      throw error
    }
  }

  function loader(dir, parent = null) {
    function requireModule(name) {
      return load(resolve(name, dir), parent)
    }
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
  builtins.process.getBuiltinModule = name => {
    if (typeof name !== 'string') throw new TypeError('Expected a module name')
    return Module.isBuiltin(name) ? load('node:' + builtinKey(name), null) : undefined
  }
  Object.defineProperty(builtins.process, 'mainModule', { get: () => main })
  Object.defineProperty(builtins.process, 'moduleLoadList', { get: () => [...loadedModules] })
  if (memory) {
    builtins.process.loadEnvFile = (name = '.env') => {
      const env = builtins.util.parseEnv(builtins.fs.readFileSync(name, 'utf8'))
      for (const [key, value] of Object.entries(env)) builtins.process.env[key] ??= value
    }
  }
  Module.Module = Module
  Module._cache = cache
  Module._extensions = extensions
  Module.builtinModules = Object.keys(builtins).flatMap(name => [name, 'node:' + name])
  return {
    require: loader('/'),
    execute: source => executeModule(source, context('/entry.mjs', {}), true),
  }
}
