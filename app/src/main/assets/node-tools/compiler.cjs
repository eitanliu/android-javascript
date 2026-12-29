const fs = require('node:fs')
const driver = require('./driver.cjs')

// 官方无 Worker 入口用 fs.read 接收标准输入，并通过 fs.writeSync 发送编译结果。
// 只给 Go 实例转接这两条管道，普通描述符继续由工作目录的文件系统处理。
function compilerFiles() {
  const files = Object.create(fs)
  let stdin
  Object.defineProperty(files, 'read', {
    set(read) { stdin = read },
    get() {
      return (fd, ...args) => fd === 0 ? stdin(fd, ...args) : fs.read(fd, ...args)
    },
  })
  files.write = function (fd, bytes, offset, length, position, callback) {
    if (fd > 2) return fs.write(fd, bytes, offset, length, position, callback)
    callback(null, files.writeSync(fd, bytes.subarray(offset, offset + length)), bytes)
  }
  // 共享存储可能不公开文件属主。Go 要求两个字段都是整数，仅在编译器中用 -1 表示未知。
  for (const method of ['stat', 'lstat', 'fstat']) {
    files[method] = (file, callback) => fs[method](file, (error, stats) => {
      if (error || (stats.uid != null && stats.gid != null)) return callback(error, stats)
      callback(null, Object.assign(Object.create(stats), { uid: stats.uid ?? -1, gid: stats.gid ?? -1 }))
    })
  }
  return files
}

let ready
let configure = options => options
exports.configureBuild = apply => { configure = apply }
async function start() {
  globalThis.self ??= globalThis
  globalThis.fs = compilerFiles()
  const bytes = await fs.promises.readFile('/compiler.wasm')
  await driver.initialize({ worker: false, wasmModule: await WebAssembly.compile(bytes) })
}

exports.version = driver.version
exports.workingDirectory = '/project'
exports.build = async options => {
  await (ready ??= start())
  return driver.build({ absWorkingDir: exports.workingDirectory, legalComments: 'external', ...configure(options), write: false })
}
exports.transform = async (source, options) => {
  await (ready ??= start())
  return driver.transform(source, { legalComments: 'external', ...options })
}
exports.stop = () => {
  if (ready) driver.stop()
  ready = undefined
}
