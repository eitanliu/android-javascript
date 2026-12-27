import path from 'path-browserify'
import { installGlob } from './glob'
import { invalidArgumentType } from './platform-operations'

const modeTypes = new Map([
  [0o100000, 1], [0o040000, 2], [0o120000, 3], [0o010000, 4],
  [0o140000, 5], [0o020000, 6], [0o060000, 7],
])

export function direntType(data) {
  if (data.mode !== undefined) return modeTypes.get(Number(data.mode) & 0o170000) ?? 0
  return data.directory ? 2 : data.link ? 3 : 1
}

// 内存卷和宿主目录只公开名称与父路径。目录项类型由枚举时的快照确定。
export class Dirent {
  #type
  constructor(name, type, parentPath) {
    this.#type = type
    this.name = name
    this.parentPath = parentPath
  }
  isDirectory() {
    return this.#type === 2
  }
  isFile() {
    return this.#type === 1
  }
  isSymbolicLink() {
    return this.#type === 3
  }
  isFIFO() {
    return this.#type === 4
  }
  isSocket() {
    return this.#type === 5
  }
  isCharacterDevice() {
    return this.#type === 6
  }
  isBlockDevice() {
    return this.#type === 7
  }
}

// 同步和回调形式按队列遍历，Promise 形式先访问最后收集的子目录。
export function* directoryListing(base, options, promise, input) {
  const format = typeof options === 'string' ? options : options?.encoding ?? 'utf8'
  const encode = value => format === 'buffer' ? Buffer.from(value)
    : format === 'utf8' ? value : Buffer.from(value).toString(format)
  const items = []
  const pending = ['']
  let index = 0
  while (index < pending.length) {
    const relative = promise ? pending.pop() : pending[index++]
    const folder = relative ? path.join(base, relative) : base
    const parent = !relative && ArrayBuffer.isView(input) ? input : folder
    const rows = yield folder
    for (const entry of rows) {
      const type = direntType(entry)
      const name = encode(entry.name)
      // Promise 的 Dirent 遍历只为子目录拼接路径，其他递归形式会拼接每个条目。
      if (options?.recursive && (!promise || !options.withFileTypes || type === 2)) {
        if (typeof parent !== 'string') invalidArgumentType('path', 'of type string', parent)
        if (typeof name !== 'string') invalidArgumentType('path', 'of type string', name)
      }
      if (options?.recursive && type === 2) pending.push(path.join(relative, entry.name))
      if (options?.withFileTypes) items.push(new Dirent(name, type, parent))
      else items.push(relative ? encode(path.join(relative, entry.name)) : name)
    }
  }
  return items
}

// chdir 失败时公开原工作目录和调用方传入的目标，不泄露内部 stat 使用的归一化路径。
export function chdirError(error, path, dest) {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
    const missing = error.code === 'ENOENT'
    error.errno = missing ? -2 : -20
    const reason = missing ? 'no such file or directory' : 'not a directory'
    error.message = error.code + ': ' + reason + ", chdir '" + path + "' -> '" + dest + "'"
  }
  return Object.assign(error, { syscall: 'chdir', path, dest })
}

export function commonFiles(fs) {
  fs.promises.constants = fs.constants
  installGlob(fs)
  return fs
}
