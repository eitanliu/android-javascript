import path from 'path-browserify'
import { canonical, resolver } from './resolver'

export function createLoader(sources, builtins) {
  const files = new Map()
  const cache = new Map()
  for (const [name, source] of Object.entries(sources)) {
    const file = canonical(name)
    if (files.has(file)) throw new Error('Duplicate module ' + file)
    files.set(file, source.replace(/^\uFEFF/, ''))
  }
  const resolve = resolver(files, builtins)
  function loader(dir) {
    function requireModule(name) {
      const file = resolve(name, dir)
      if (file.startsWith('node:')) return builtins[file.slice(5)]
      if (cache.has(file)) return cache.get(file).exports
      const module = { filename: file, exports: {}, loaded: false }
      // 在执行前缓存，允许循环引用读取部分初始化的 exports。
      cache.set(file, module)
      try {
        const source = files.get(file)
        if (file.endsWith('.json')) {
          module.exports = JSON.parse(source)
        } else {
          const folder = path.dirname(file)
          module.require = loader(folder)
          const compile = new Function('exports', 'require', 'module', '__filename', '__dirname',
            source.replace(/^#![^\n]*/, '') + '\n//# sourceURL=' + encodeURI(file))
          compile.call(module.exports, module.exports, module.require, module, file, folder)
        }
        module.loaded = true
        return module.exports
      } catch (error) {
        cache.delete(file)
        throw error
      }
    }
    requireModule.resolve = name => resolve(name, dir)
    return requireModule
  }
  return loader('/')
}
