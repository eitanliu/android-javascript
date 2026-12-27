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
