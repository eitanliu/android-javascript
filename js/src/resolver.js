import path from 'path-browserify'
import { detectsModule } from './esm'
import { invalidArgumentType } from './platform-operations'

export function canonical(name) {
  if (typeof name !== 'string' || /[\0\\]/.test(name)) throw new TypeError('Invalid module path')
  const relative = path.normalize(name.replace(/^\/+/, '')).replace(/\/$/, '')
  if (relative === '..' || relative.startsWith('../')) throw new Error('Outside project root')
  return relative === '.' ? '/' : '/' + relative
}

// 导入阶段已把每个链接解析到项目内的真实目标。相对依赖从真实目录开始查找。
export function projectPaths(links = {}) {
  const aliases = new Map(Object.entries(links).map(([from, to]) => [canonical(from), canonical(to)]))
  if (!aliases.size) return
  return file => {
    let result = ''
    for (const part of file.split('/')) {
      if (!part) continue
      const candidate = result + '/' + part
      result = aliases.get(candidate) ?? candidate
      if (result === '/') result = ''
    }
    return result || '/'
  }
}

export function builtinKey(name) {
  return name.replace(/^(node:|koss:node\/)/, '')
}

export const prefixOnly = new Set(['sqlite', 'sea', 'test', 'test/reporters'])

export function modulePaths(dir) {
  const paths = []
  for (let parent = dir; ; parent = path.dirname(parent)) {
    if (path.basename(parent) !== 'node_modules') paths.push(path.join(parent, 'node_modules'))
    if (parent === '/') return paths
  }
}

function condition(value, mode) {
  if (typeof value === 'string' || value === null) return value
  if (Array.isArray(value)) {
    for (const item of value) {
      const target = condition(item, mode)
      if (target !== undefined) return target
    }
  } else if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (['node', 'module-sync', mode, 'default'].includes(key)) {
        const target = condition(value[key], mode)
        if (target !== undefined) return target
      }
    }
  }
}

function mapped(mapping, subpath, mode) {
  if (mapping && typeof mapping === 'object' && Object.keys(mapping).some(key => /^[.#]/.test(key))) {
    if (Object.hasOwn(mapping, subpath)) return condition(mapping[subpath], mode)
    const patterns = Object.keys(mapping).filter(key => key.includes('*'))
      .sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)
    for (const key of patterns) {
      const [prefix, suffix] = key.split('*')
      if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue
      const part = subpath.slice(prefix.length, subpath.length - suffix.length)
      if (part) return condition(mapping[key], mode)?.replaceAll('*', () => part)
    }
    return
  }
  if (subpath === '.') return condition(mapping, mode)
}

function failure(code, message) {
  return Object.assign(new Error(message), { code })
}

export function resolver(files, builtins) {
  const manifests = new Map()
  const formats = new Map()
  const directories = new Set()
  for (const file of files.keys?.() ?? []) {
    for (let dir = path.dirname(file); !directories.has(dir); dir = path.dirname(dir)) {
      directories.add(dir)
    }
  }
  const real = files.real ?? (file => file)
  const isDirectory = files.directory ?? (dir => directories.has(real(dir)))
  function metadata(dir) {
    if (!manifests.has(dir)) {
      const source = files.get(path.join(dir, 'package.json'))
      manifests.set(dir, source === undefined ? {} : JSON.parse(source))
    }
    return manifests.get(dir)
  }
  function scope(dir) {
    for (let parent = dir; path.basename(parent) !== 'node_modules'; parent = path.dirname(parent)) {
      if (files.has(path.join(parent, 'package.json'))) return parent
      if (parent === '/') break
    }
  }
  function asFile(base) {
    const file = ['', '.js', '.json', '.node'].map(ext => base + ext).find(file => files.has(file))
    if (file) return real(file)
  }
  function lookup(base, directory = false) {
    const file = directory ? undefined : asFile(base)
    if (file || !isDirectory(base)) return file
    const { main } = metadata(base)
    if (typeof main === 'string' && main) {
      const entry = canonical(base + '/' + main)
      const found = asFile(entry) || asFile(path.join(entry, 'index'))
      if (found) return found
    }
    return asFile(path.join(base, 'index'))
  }

  // ESM 的相对路径和包子路径必须命中完整文件名。import.meta.resolve 只求地址，不加载文件。
  function exactImport(target, directory, loading) {
    if (!directory && files.has(target)) return real(target)
    if (!loading) return directory && target !== '/' ? target + '/' : target
    if (directory || target === '/' || isDirectory(target)) {
      throw failure('ERR_UNSUPPORTED_DIR_IMPORT', 'Directory import is not supported: ' + target)
    }
    throw failure('ERR_MODULE_NOT_FOUND', 'Cannot find module ' + target)
  }

  function packageTarget(root, target, name, mode, loading) {
    if (typeof target !== 'string' || !target.startsWith('./') ||
        target.split('/').some(part => part === '..' || part === 'node_modules')) {
      throw failure('ERR_PACKAGE_PATH_NOT_EXPORTED', 'Package path not exported: ' + name)
    }
    const entry = path.join(root, target)
    if (mode === 'import') return exactImport(entry, target.endsWith('/'), loading)
    if (files.has(entry)) return real(entry)
    throw failure('MODULE_NOT_FOUND', 'Missing package export: ' + name)
  }

  function resolve(name, dir, mode = 'require', parent, loading = true) {
    if (typeof name !== 'string') invalidArgumentType(loading ? 'id' : 'request', 'of type string', name)
    if (name === '') {
      if (mode === 'import') throw failure('ERR_MODULE_NOT_FOUND', "Cannot find package ''")
      if (!loading) throw failure('MODULE_NOT_FOUND', "Cannot find module ''")
      throw Object.assign(new TypeError("The argument 'id' must be a non-empty string. Received ''"), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    const key = builtinKey(name)
    // 仅带 node: 前缀的内置模块不能遮蔽同名 npm 包。
    if (!prefixOnly.has(name) && Object.hasOwn(builtins, key)) return 'node:' + key
    if (key !== name) {
      if (!loading && name.startsWith('node:')) {
        if (mode === 'import') return name
        throw failure('MODULE_NOT_FOUND', "Cannot find module '" + name + "'")
      }
      throw failure('ERR_UNKNOWN_BUILTIN_MODULE', 'No such built-in module: ' + name)
    }
    const directory = /(?:^|\/)(?:\.{1,2})?$/.test(name)
    if (name.startsWith('/') || /^\.{1,2}(\/|$)/.test(name)) {
      const target = canonical(name.startsWith('/') ? name : dir + '/' + name)
      if (mode === 'import') return exactImport(target, directory, loading)
      const file = lookup(target, directory)
      if (file) return file
    } else {
      const owner = scope(dir)
      if (name.startsWith('#')) {
        const target = owner && mapped(metadata(owner).imports, name, mode)
        if (typeof target !== 'string' || target.startsWith('#')) {
          throw failure('ERR_PACKAGE_IMPORT_NOT_DEFINED', 'Package import not defined: ' + name)
        }
        if (target.startsWith('./')) return packageTarget(owner, target, name, mode, loading)
        if (target.startsWith('../') || target.startsWith('/')) {
          throw failure('ERR_INVALID_PACKAGE_TARGET', 'Invalid package import: ' + name)
        }
        return resolve(target, owner, mode, parent, loading)
      }
      const parts = name.split('/')
      if (parts.at(-1) === '') parts.pop()
      if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('Invalid package path')
      const pkg = parts.splice(0, name.startsWith('@') ? 2 : 1).join('/')
      const subpath = (parts.length ? './' + parts.join('/') : '.') + (directory ? '/' : '')
      if (owner && metadata(owner).name === pkg && metadata(owner).exports != null) {
        return packageTarget(owner, mapped(metadata(owner).exports, subpath, mode), name, mode, loading)
      }
      for (const base of modulePaths(dir)) {
        const root = path.join(base, pkg)
        if (isDirectory(root)) {
          const { exports } = metadata(root)
          if (exports != null) return packageTarget(root, mapped(exports, subpath, mode), name, mode, loading)
          if (mode === 'import' && subpath !== '.') return exactImport(path.join(root, ...parts), directory, loading)
        }
        const found = lookup(path.join(root, ...parts), directory)
        if (found) return found
      }
    }
    const missing = mode === 'import' ? 'ERR_MODULE_NOT_FOUND' : 'MODULE_NOT_FOUND'
    throw failure(missing, "Cannot find module '" + name + "'")
  }
  resolve.clearManifests = () => {
    manifests.clear()
    formats.clear()
  }
  function packageType(file) {
    const root = scope(path.dirname(file))
    return root === undefined ? undefined : metadata(root).type
  }
  resolve.typeScriptFormat = file => {
    if (file.endsWith('.mts')) return 'module-typescript'
    if (file.endsWith('.cts')) return 'commonjs-typescript'
    const type = packageType(file)
    return type === 'module' || type === 'commonjs' ? type + '-typescript' : 'typescript'
  }
  resolve.isModule = file => {
    if (file.endsWith('.mjs') || file.endsWith('.mts')) return true
    if (path.extname(file) && !file.endsWith('.js') && !file.endsWith('.ts')) return false
    if (file.startsWith('node:')) return false
    if (formats.has(file)) return formats.get(file)
    const type = packageType(file)
    const esm = type === 'module' || (type !== 'commonjs' && detectsModule(files.get(file) ?? ''))
    formats.set(file, esm)
    return esm
  }
  return resolve
}
