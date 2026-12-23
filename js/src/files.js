import path from 'path-browserify'
import { canonical } from './resolver'

export function memoryFiles(sources) {
  // 仅选择内存模式时创建虚拟卷，不调用宿主文件端口。
  const fs = require('@jspm/core/nodelibs/fs').default
  const paths = new Set()
  for (const [name, source] of Object.entries(sources)) {
    const file = canonical(name)
    if (paths.has(file)) throw new Error('Duplicate module ' + file)
    paths.add(file)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, source)
  }
  return fs
}

export function fileSystem(request) {
  const perform = (...args) => request('fs', args).promise
  const encoding = options => typeof options === 'string' ? options : options?.encoding
  const write = method => async (path, value, options) => {
    const bytes = Buffer.from(value, encoding(options))
    if (bytes.length > 1024 * 1024) throw new RangeError('File too large')
    await perform(method, path, bytes.toString('base64'))
  }
  const promises = {
    async readFile(path, options) {
      const bytes = Buffer.from(await perform('readFile', path), 'base64')
      return encoding(options) ? bytes.toString(encoding(options)) : bytes
    },
    writeFile: write('writeFile'),
    appendFile: write('appendFile'),
    readdir: path => perform('readdir', path),
    async mkdir(path, options) {
      await perform('mkdir', path, !!options?.recursive)
    },
    async unlink(path) {
      await perform('unlink', path)
    },
    async access(path) {
      await perform('access', path)
    },
    async stat(path) {
      const data = await perform('stat', path)
      return {
        ...data,
        mtime: new Date(data.mtimeMs),
        isFile: () => !data.directory,
        isDirectory: () => data.directory,
      }
    },
  }
  const fs = { promises }
  for (const [name, fn] of Object.entries(promises)) {
    fs[name] = (...args) => {
      const callback = args.pop()
      if (typeof callback !== 'function') throw new TypeError('Missing callback')
      fn(...args).then(value => callback(null, value), error => callback(error))
    }
  }
  return fs
}
