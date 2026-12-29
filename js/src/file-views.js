import path from 'path-browserify'
import constants from '@jspm/core/nodelibs/constants'

// 同一会话的所有挂载共用编号。宿主描述符从 3 递增，视图句柄从有符号整数的另一端分配。
export function viewDescriptors() {
  let next = 0x7fffffff
  return () => next--
}

// 同一会话中由引擎维护的只读文件。句柄保留打开时的文件对象，路径删除后仍可读到原来的内容。
export function fileViews(allocate = viewDescriptors()) {
  const entries = new Map()
  const handles = new Map()
  let sequence = 0

  function attach(name, file) {
    const time = Date.now()
    const view = { file, ino: ++sequence, birthtimeMs: time, atimeMs: time }
    entries.set(name, view)
    return () => {
      if (entries.get(name) === view) entries.delete(name)
      view.unlinked = true
    }
  }
  function stat(view) {
    const { file, ino, birthtimeMs, atimeMs, unlinked } = view
    const size = file.length
    const mtimeMs = file.modified ?? birthtimeMs
    return {
      mode: 0o100400, size, ino, nlink: unlinked ? 0 : 1, dev: 0, rdev: 0,
      blksize: 4096, blocks: Math.ceil(size / 512), birthtimeMs, atimeMs, mtimeMs, ctimeMs: mtimeMs,
    }
  }
  function read(view, offset, size) {
    view.atimeMs = Date.now()
    const end = Math.min(offset + size, view.file.length)
    return Buffer.from(view.file.bytes.subarray(offset, end))
  }
  function lookup(op, name, args) {
    const view = entries.get(name)
    if (!view) return
    if (op === 'stat' || op === 'lstat') return stat(view)
    if (op === 'realpath') return name
    if (op === 'readFile') return read(view, 0, view.file.length)
    if (op === 'access') {
      if (args[0] & ~7) throw Error('EINVAL')
      if (args[0] & 3) throw Error('EACCES')
      return null
    }
    if (op === 'open') {
      const [flags] = args
      const write = constants.O_WRONLY | constants.O_RDWR | constants.O_TRUNC | constants.O_CREAT
      if (!(flags === 'r' || flags === 'rs' || flags === 'sr' ||
          typeof flags === 'number' && !(flags & write))) throw Error('EROFS')
      if (typeof flags === 'number' && flags & constants.O_DIRECTORY) throw Error('ENOTDIR')
      const fd = allocate()
      handles.set(fd, { view, position: 0 })
      return fd
    }
    if (op === 'readlink') throw Error('EINVAL')
    if (op === 'readdir') throw Error('ENOTDIR')
    if (op !== 'statfs') throw Error('EROFS')
  }
  function handle(op, fd, args) {
    const item = handles.get(fd)
    if (!item) return
    if (op === 'stat') return stat(item.view)
    if (op === 'close') {
      handles.delete(fd)
      return null
    }
    if (op === 'read') {
      const [size, at] = args
      const current = Number(at) === -1
      const bytes = read(item.view, current ? item.position : Number(at), size)
      if (current) item.position += bytes.length
      return bytes
    }
    if (op === 'sync' || op === 'datasync') return null
    throw Error('EBADF')
  }
  function list(folder, rows, typed) {
    if (!entries.size) return rows
    for (const name of entries.keys()) {
      if (path.dirname(name) !== path.resolve(folder)) continue
      const base = path.basename(name)
      if (!rows.some(row => (typed ? row.name : row) === base)) rows.push(typed ? { name: base, mode: 0o100400 } : base)
    }
    return rows.sort((a, b) => {
      const left = typed ? a.name : a
      const right = typed ? b.name : b
      return left < right ? -1 : left > right ? 1 : 0
    })
  }
  return { attach, lookup, handle, list }
}
