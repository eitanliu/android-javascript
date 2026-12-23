import path from 'path-browserify'

export function canonical(name) {
  if (typeof name !== 'string' || /[\0\\]/.test(name)) throw new TypeError('Invalid module path')
  const relative = path.normalize(name.replace(/^\/+/, '')).replace(/\/$/, '')
  if (relative === '..' || relative.startsWith('../')) throw new Error('Outside project root')
  return relative === '.' ? '/' : '/' + relative
}

function condition(value) {
  if (typeof value === 'string' || value === null) return value
  if (Array.isArray(value)) {
    for (const item of value) {
      const target = condition(item)
      if (target !== undefined) return target
    }
  } else if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (['node', 'require', 'default'].includes(key)) {
        const target = condition(value[key])
        if (target !== undefined) return target
      }
    }
  }
}

function exported(mapping, subpath) {
  if (mapping && typeof mapping === 'object' && Object.keys(mapping).some(key => key.startsWith('.'))) {
    if (Object.hasOwn(mapping, subpath)) return condition(mapping[subpath])
    const patterns = Object.keys(mapping).filter(key => key.includes('*'))
      .sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)
    for (const key of patterns) {
      const [prefix, suffix] = key.split('*')
      if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue
      const part = subpath.slice(prefix.length, subpath.length - suffix.length)
      if (part) return condition(mapping[key])?.replaceAll('*', () => part)
    }
    return
  }
  if (subpath === '.') return condition(mapping)
}

export function resolver(files, builtins) {
  const manifests = new Map()
  const directories = new Set()
  for (const file of files.keys()) {
    for (let dir = path.dirname(file); !directories.has(dir); dir = path.dirname(dir)) {
      directories.add(dir)
    }
  }
  function metadata(dir) {
    if (!manifests.has(dir)) {
      const source = files.get(path.join(dir, 'package.json'))
      manifests.set(dir, source === undefined ? {} : JSON.parse(source))
    }
    return manifests.get(dir)
  }
  function asFile(base) {
    return ['', '.js', '.json', '.cjs'].map(ext => base + ext).find(file => files.has(file))
  }
  function lookup(base) {
    const file = asFile(base)
    if (file || !directories.has(base)) return file
    const { main } = metadata(base)
    if (typeof main === 'string' && main) {
      const entry = canonical(base + '/' + main)
      const found = asFile(entry) || asFile(path.join(entry, 'index'))
      if (found) return found
    }
    return asFile(path.join(base, 'index'))
  }
  return function resolve(name, dir) {
    if (typeof name !== 'string' || !name) throw new TypeError('Expected a module name')
    const key = name.replace(/^node:/, '')
    if (Object.hasOwn(builtins, key)) return 'node:' + key
    if (name.startsWith('node:')) throw new Error('Unsupported builtin ' + name)
    if (name.startsWith('/') || /^\.{1,2}(\/|$)/.test(name)) {
      const file = lookup(canonical(name.startsWith('/') ? name : dir + '/' + name))
      if (file) return file
    } else {
      const parts = name.split('/')
      if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('Invalid package path')
      const pkg = parts.splice(0, name.startsWith('@') ? 2 : 1).join('/')
      const subpath = parts.length ? './' + parts.join('/') : '.'
      for (let parent = dir; ; parent = path.dirname(parent)) {
        const root = path.join(parent, 'node_modules', pkg)
        if (directories.has(root)) {
          const { exports } = metadata(root)
          if (exports != null) {
            const target = exported(exports, subpath)
            if (typeof target !== 'string' || !target.startsWith('./') || target.split('/').includes('..')) {
              throw new Error('Package path not exported: ' + name)
            }
            const entry = path.join(root, target)
            if (files.has(entry)) return entry
            throw new Error('Missing package export: ' + name)
          }
        }
        const found = lookup(path.join(root, ...parts))
        if (found) return found
        if (parent === '/') break
      }
    }
    throw new Error('Cannot find module ' + name)
  }
}
