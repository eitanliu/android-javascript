// 只向本次测试在仪器包缓存中新建的目录传输夹具，交接前关闭存储，双方分别重开检查。
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { source } = require('./web-storage.cjs')

const serial = process.argv[2]
if (!serial || process.argv.length !== 3) throw Error('Expected a single Android device serial')
const application = 'com.eitanliu.javascript.test'
const name = randomUUID()
const remote = 'cache/web-storage-exchange/' + name

function adb(args, input) {
  return execFileSync('adb', ['-s', serial, ...args], { input, maxBuffer: Infinity })
}

function send(file, data) {
  adb(['shell', '-T', 'run-as ' + application + " sh -c 'cat >" + remote + '/' + file + "'"], data)
}

function verify(file, action) {
  const result = execFileSync(process.execPath, [
    '--experimental-webstorage', '--no-warnings', '--localstorage-file=' + file,
    join(__dirname, 'web-storage.cjs'), action,
  ])
  assert.equal(result.toString().trim(), 'ok')
}

const folder = mkdtempSync(join(tmpdir(), 'node-web-storage-'))
try {
  const original = join(folder, 'original.db')
  verify(original, 'init')
  adb(['shell', 'run-as', application, 'mkdir', '-p', 'cache/web-storage-exchange'])
  adb(['shell', 'run-as', application, 'mkdir', remote])
  try {
    send('node.db', readFileSync(original))
    for (const action of ['update', 'create']) send(action + '.cjs', source(action))
    const output = adb([
      'shell', 'am', 'instrument', '-w', '-e', 'webStorageExchange', name,
      '-e', 'class', 'com.eitanliu.javascript.WebStorageTest#exchangeWithNode',
      application + '/androidx.test.runner.AndroidJUnitRunner',
    ]).toString()
    assert.match(output, /^OK \(1 test\)/m)
    for (const origin of ['node', 'android']) {
      const file = join(folder, origin + '.db')
      writeFileSync(file, adb(['exec-out', 'run-as', application, 'cat', remote + '/' + origin + '.db']))
      verify(file, 'check')
    }
    console.log(JSON.stringify({ node: process.version, updatedByAndroid: true, createdByAndroid: true, checkedByNode: true }))
  } finally {
    adb(['shell', 'run-as', application, 'rm', '-rf', remote])
  }
} finally {
  rmSync(folder, { recursive: true, force: true })
}
