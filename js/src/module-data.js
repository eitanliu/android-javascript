import path from 'path-browserify'
import { canonical, projectPaths } from './resolver'
import { rawPath } from './files'
import { checkAbort } from './file-writers'
import { alternateCall, hostOperation, operationTarget } from './host-sync'

function readOptions(options) {
  if (typeof options === 'string') options = { encoding: options }
  const { encoding, signal } = options ?? {}
  if ((options != null && typeof options !== 'object') || (signal !== undefined && typeof signal?.aborted !== 'boolean')) {
    throw Object.assign(new TypeError('Invalid read options'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  if (encoding && encoding !== 'buffer' && !Buffer.isEncoding(encoding)) {
    throw Object.assign(new TypeError('Invalid encoding'), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  return options ?? {}
}

// 只覆盖已登记的项目资源。普通文件仍经过原文件系统和目录授权，二进制内容不进入启动脚本。
export function installModuleData(fs, request, { wasmFiles: names = [], memoryFileSystem: memory, moduleLinks }) {
  const paths = new Map(names.map(name => [canonical(name), name]))
  if (!paths.size) return paths
  const real = projectPaths(moduleLinks)
  const pending = new Map()
  function location(file) {
    if (!paths.size || (typeof file !== 'string' && !(file instanceof URL) && !(file instanceof Uint8Array))) return
    const name = rawPath(file)
    if (!name || name.endsWith('/')) return
    const full = path.resolve(process.cwd(), name)
    const key = real ? real(full) : full
    if (!paths.has(key)) return
    // 用户在首次读取前写入的内存文件优先于项目资源。
    if (memory && fs.existsSync(key)) {
      paths.delete(key)
      return
    }
    return key
  }
  async function load(key) {
    try {
      const token = await request('wasm', [paths.get(key)]).promise
      const bytes = Buffer.from(await android.consumeNamedDataAsArrayBuffer(token))
      if (memory) {
        if (!fs.existsSync(key)) {
          // 项目二进制按需装入当前视图，后续脚本写入才属于可复用卷的修改。
          request.loadingResource = key
          try {
            fs.writeFileSync(key, bytes)
          } finally {
            delete request.loadingResource
          }
        }
        paths.delete(key)
      }
      return bytes
    } catch (error) {
      if (/^E[A-Z0-9_]+$/.test(error.message)) error.code = error.message
      error.path = key
      error.syscall = 'readFile'
      throw error
    }
  }
  const read = fs.promises.readFile
  async function asset(key, options, synchronous = false) {
    const { encoding, signal, flag } = options
    if (!synchronous) checkAbort(signal)
    if (!memory && flag != null && !['r', 'rs', 'sr', 0].includes(flag)) {
      throw Object.assign(new Error('Read-only project resource'), { code: 'EROFS', path: key, syscall: 'open' })
    }
    if (!pending.has(key)) pending.set(key, load(key).finally(() => pending.delete(key)))
    const data = await pending.get(key)
    if (!synchronous) checkAbort(signal)
    if (memory) return synchronous ? sync(key, options) : read(key, options)
    return encoding ? data.toString(encoding) : Buffer.from(data)
  }
  fs.promises.readFile = async function readFile(file, options) {
    const key = location(file)
    return key ? asset(key, readOptions(options)) : read(file, options)
  }
  const callback = fs.readFile
  fs.readFile = function readFile(file, options, fn) {
    const key = location(file)
    if (!key) return callback(...arguments)
    if (typeof options === 'function') {
      fn = options
      options = undefined
    }
    if (typeof fn !== 'function') throw Object.assign(new TypeError('Missing callback'), { code: 'ERR_INVALID_ARG_TYPE' })
    asset(key, readOptions(options)).then(data => fn(null, data), fn)
  }
  const sync = operationTarget(fs.readFileSync)
  function readSync(file, options) {
    const key = location(file)
    return key ? asset(key, readOptions(options), true) : sync(file, options)
  }
  if (memory) alternateCall(fs.readFileSync, readSync)
  else fs.readFileSync = Object.defineProperty(hostOperation('readFileSync', readSync), 'length', { value: 2 })
  return paths
}
