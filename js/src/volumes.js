import path from 'path-browserify'
import { installGlob } from './glob'

// 同步和回调形式按队列遍历，Promise 形式先访问最后收集的子目录。
export function* directoryListing(base, options, promise) {
  const format = typeof options === 'string' ? options : options?.encoding ?? 'utf8'
  const encode = value => format === 'buffer' ? Buffer.from(value)
    : format === 'utf8' ? value : Buffer.from(value).toString(format)
  const items = []
  const pending = ['']
  let index = 0
  while (index < pending.length) {
    const relative = promise ? pending.pop() : pending[index++]
    const folder = relative ? path.join(base, relative) : base
    const rows = yield folder
    for (const entry of rows) {
      const location = path.join(relative, entry.name)
      if (options?.recursive && entry.isDirectory()) pending.push(location)
      if (options?.withFileTypes) {
        entry.name = encode(entry.name)
        entry.parentPath = folder
        items.push(entry)
      } else items.push(encode(location))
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
