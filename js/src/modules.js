import path from 'path-browserify'
import { canonical, resolver, builtinKey, modulePaths } from './resolver'

export function createLoader(sources, builtins) {
  const files = new Map()
  const cache = Object.create(null)
  let main
  for (const [name, source] of Object.entries(sources)) {
    const file = canonical(name)
    if (files.has(file)) throw new Error('Duplicate module ' + file)
    files.set(file, source.replace(/^\uFEFF/, ''))
  }
  const resolve = resolver(files, builtins)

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
      const compile = new Function('exports', 'require', 'module', '__filename', '__dirname',
        source.replace(/^#![^\n]*/, '') + '\n//# sourceURL=' + encodeURI(file))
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
      return load(resolve(entry, '/'), null, true)
    }
  }

  const extensions = Object.create(null)
  extensions['.js'] = (module, file) => module._compile(files.get(file), file)
  extensions['.json'] = (module, file) => {
    module.exports = JSON.parse(files.get(file))
  }

  function load(file, parent, entry = false) {
    if (file.startsWith('node:')) return builtins[file.slice(5)]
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
      if (extension === '.node' || extension === '.mjs') {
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
  Module.Module = Module
  Module._cache = cache
  Module._extensions = extensions
  Module.builtinModules = Object.keys(builtins).flatMap(name => [name, 'node:' + name])
  return loader('/')
}
