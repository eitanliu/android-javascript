import path from 'path-browserify'
import picomatch from 'picomatch/posix.js'
import { pathModules } from './paths'

function invalid(name) {
  throw Object.assign(new TypeError('Invalid ' + name), { code: 'ERR_INVALID_ARG_TYPE' })
}

function matcher(pattern) {
  return picomatch(pattern, { nonegate: true })
}

// 同一目录的多个模式共用一次读取。普通片段只前进一级，** 可以停留在当前片段或进入下一片段。
function startingPoints(patterns, cwd) {
  const roots = new Map()
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') invalid('pattern')
    const parts = pattern.split('/').filter(part => part && part !== '.')
    let base = pattern.startsWith('/') ? '/' : '.'
    while (parts[0] === '..') {
      base = path.join(base, parts.shift())
    }
    if (!parts.length && base === '.') continue
    let state = { end: true, directory: pattern.endsWith('/') }
    for (const part of parts.reverse()) {
      state = part === '**' ? { recursive: true, next: state } : { test: matcher(part), part, next: state }
    }
    if (!roots.has(base)) {
      const folder = path.isAbsolute(base) ? base : path.join(cwd, base)
      roots.set(base, { name: base, folder, states: [], parents: new Set() })
    }
    roots.get(base).states.push(state)
  }
  return [...roots.values()]
}

function rootEntry(fs, folder, file = false) {
  const entry = new fs.Dirent(path.basename(folder), file ? 1 : 2, path.dirname(folder))
  entry.name = path.basename(folder)
  entry.parentPath = path.dirname(folder)
  if (!entry.isDirectory() && !entry.isFile()) entry.mode = file ? 0o100000 : 0o040000
  return entry
}

function* walk(fs, pattern, options) {
  if (options == null || typeof options !== 'object') invalid('options')
  const { withFileTypes, exclude, followSymlinks = false } = options
  const cwd = options.cwd instanceof URL ? pathModules.url.fileURLToPath(options.cwd) : options.cwd ?? '.'
  if (typeof cwd !== 'string') invalid('cwd')
  if (typeof followSymlinks !== 'boolean') invalid('followSymlinks')
  const filter = typeof exclude === 'function' ? exclude : null
  if (!filter && exclude !== undefined && !Array.isArray(exclude)) invalid('exclude')
  const skipped = Array.isArray(exclude) ? exclude.map(item => {
    if (typeof item !== 'string') invalid('exclude')
    const test = matcher(item.replace(/^\.\//, ''))
    return (name, folder, directory) => {
      const target = path.isAbsolute(item) ? path.resolve(process.cwd(), folder) : name
      return test(target) || (directory && test(target + '/'))
    }
  }) : []
  const todo = startingPoints(Array.isArray(pattern) ? pattern : [pattern], cwd)
  const emitted = new Set()
  while (todo.length) {
    const { name, folder, entry, states, parents } = todo.pop()
    const active = new Set(states)
    for (const state of active) if (state.recursive) active.add(state.next)
    let ancestors = parents
    if (followSymlinks) {
      const real = yield { op: 'realpath', folder }
      if (real === undefined || parents.has(real)) continue
      ancestors = new Set(parents).add(real)
    }
    const entries = yield { op: 'readdir', folder }
    if (!entries) {
      if (!entry && [...active].some(state => state.end && !state.directory)) {
        const current = yield { op: 'stat', folder }
        if (current?.isFile()) yield { value: withFileTypes ? rootEntry(fs, folder, true) : name }
      }
      continue
    }
    if (!emitted.has(name) && [...active].some(state => state.end)) {
      emitted.add(name)
      yield { value: withFileTypes ? entry ?? rootEntry(fs, folder) : name }
    }
    for (const child of entries) {
      const next = path.join(name, child.name)
      const location = path.join(folder, child.name)
      const link = child.isSymbolicLink()
      let directory = child.isDirectory()
      if (link && (followSymlinks || [...active].some(state => state.part === child.name && !state.next.end))) {
        directory = !!(yield { op: 'stat', folder: location })?.isDirectory()
      }
      if (skipped.some(skip => skip(next, location, directory))) continue
      let selected = false
      const more = new Set()
      for (const state of active) {
        if (state.end) continue
        const tail = state.next
        if (state.recursive) {
          if (child.name.startsWith('.') || filter?.(withFileTypes ? child : child.name)) continue
          if (directory && (!link || followSymlinks)) more.add(state)
          else if (tail.end && !tail.directory) selected = true
        } else if (state.test(child.name)) {
          if (tail.end && !tail.directory) selected = true
          else if (directory) more.add(tail)
        }
      }
      if (selected && !emitted.has(next)) {
        emitted.add(next)
        yield { value: withFileTypes ? child : next }
      }
      if (more.size && !filter?.(withFileTypes ? child : next)) {
        todo.push({ name: next, folder: location, entry: child, states: more, parents: ancestors })
      }
    }
  }
}

function missing(error) {
  if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error
}

// 两种文件系统执行同一遍历逻辑。实时目录逐次请求宿主，内存卷在同一个调用栈完成。
export function installGlob(fs, memory = false) {
  fs.promises.glob = async function *glob(pattern, options) {
    const iterator = walk(fs, pattern, options === undefined ? {} : options)
    let result
    for (let step = iterator.next(); !step.done; step = iterator.next(result)) {
      const { op, folder, value } = step.value
      if (!op) yield value
      else {
        try {
          result = op === 'readdir' ? await fs.promises.readdir(folder, { withFileTypes: true }) : await fs.promises[op](folder)
        } catch (error) {
          result = missing(error)
        }
      }
    }
  }
  fs.glob = (pattern, options, callback) => {
    if (typeof options === 'function') {
      callback = options
      options = undefined
    }
    if (typeof callback !== 'function') invalid('callback')
    const collect = async () => {
      const entries = []
      for await (const item of fs.promises.glob(pattern, options)) entries.push(item)
      return entries
    }
    collect().then(entries => callback(null, entries), error => callback(error))
  }
  if (!memory) return
  fs.globSync = (pattern, options) => {
    const iterator = walk(fs, pattern, options === undefined ? {} : options)
    const entries = []
    let result
    for (let step = iterator.next(); !step.done; step = iterator.next(result)) {
      const { op, folder, value } = step.value
      if (!op) entries.push(value)
      else {
        try {
          result = op === 'readdir' ? fs.readdirSync(folder, { withFileTypes: true }) : fs[op + 'Sync'](folder)
        } catch (error) {
          result = missing(error)
        }
      }
    }
    return entries
  }
}
