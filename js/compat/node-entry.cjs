// 每条原生用例在单独进程执行，写入独立结果文件，普通标准流不承担协议传输。
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const test = JSON.parse(fs.readFileSync(0, 'utf8'))
const output = path.resolve('../result.json')
const filename = path.resolve(test.filename)
const load = test.npm ? require : createRequire(filename)
const write = fs.writeFileSync
const stringify = JSON.stringify
let failedOnce = false
let finished = false
let naturalExit = false
function finish(record) {
  if (failedOnce) return
  finished = true
  failedOnce = record.status === 'fail'
  write(output, stringify(record))
}

function failed(error) {
  const { name = 'Error', code, message = String(error), stack } = error ?? {}
  finish({ status: code === 'ERR_TEST_SKIP' ? 'skip' : 'fail', error: { name, code, message, stack } })
}

process.on('uncaughtExceptionMonitor', error => {
  if (!process.listenerCount('uncaughtException') && !process.hasUncaughtExceptionCaptureCallback()) failed(error)
})
process.once('beforeExit', () => { naturalExit = true })
process.on('exit', () => {
  if (naturalExit && !finished) failed(new Error('Unsettled test promise at process exit'))
})
process.argv = [process.execPath, filename, ...(test.args ?? [])]
Object.assign(process.env, test.env ?? {})
Promise.resolve().then(async () => {
  const execute = new AsyncFunction('require', '__filename', '__dirname', test.source)
  const value = await execute(load, test.filename, path.posix.dirname(test.filename))
  const returnType = value === null ? 'null' : typeof value
  const text = Object.is(value, -0) ? '-0' : typeof value === 'object' ? stringify(value) : String(value)
  finish({ status: 'pass', returnType, value: text })
}).catch(failed)
