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

// 仅此用例在当前隔离进程内生成一次性身份。证书包不进入测试计划、附件或结果文件。
async function certificateExchange(execute) {
  if (test.id !== 'behavior/crypto-rsa-exchange' || test.fixtures?.length) throw Error('Invalid certificate case')
  const crypto = require('node:crypto')
  const fixture = require('../test/audit/rsa-fixture.cjs')
  const { input, privateKey } = fixture.bundle()
  const data = { ...fixture.request(), ...input }
  function localRequire(name) {
    if (name === './exchange.cjs') return require('../test/audit/rsa.cjs')
    if (name === './input.json') return data
    return load(name)
  }
  const output = await execute(localRequire, test.filename, path.posix.dirname(test.filename))
  const options = { key: privateKey, oaepHash: 'sha256', oaepLabel: Buffer.from('checked') }
  const value = crypto.privateDecrypt(options, Buffer.from(output, 'base64'))
  if (value.toString() !== 'sample') throw Error('Certificate exchange mismatch')
  return 'ok'
}

Promise.resolve().then(async () => {
  const execute = new AsyncFunction('require', '__filename', '__dirname', test.source)
  const value = test.mode === 'certificate-exchange'
    ? await certificateExchange(execute)
    : await execute(load, test.filename, path.posix.dirname(test.filename))
  const returnType = value === null ? 'null' : typeof value
  const text = Object.is(value, -0) ? '-0' : typeof value === 'object' ? stringify(value) : String(value)
  finish({ status: 'pass', returnType, value: text })
}).catch(failed)
