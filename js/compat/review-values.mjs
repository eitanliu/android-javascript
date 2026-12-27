import { constants } from 'node:os'
import { getSystemErrorName } from 'node:util'

function sample(name, run, input, verificationTypes, options = {}) {
  const id = 'behavior/values-' + name
  const apis = Object.keys(verificationTypes)
  return {
    id, filename: id + '.cjs', category: 'behavior', apis, verifiedApis: apis, verificationTypes,
    modules: [...new Set(apis.map(path => path.split('.')[0]))],
    source: 'return await (' + run.toString() + ')(require, ' + JSON.stringify(input) + ')',
    ...options,
  }
}

// 按实际导出入口取符号。每次用新的 EventTarget 和 EventEmitter 核验上限、通知及监听器拒绝。
const receivers = {
  child_process: 'ChildProcess', cluster: 'Worker', crypto: 'Cipheriv Decipheriv Hash Hmac Sign Verify',
  dgram: 'Socket', domain: 'Domain', events: '- EventEmitter EventEmitterAsyncResource',
  fs: 'FileReadStream FileWriteStream ReadStream Utf8Stream WriteStream',
  http: 'Agent ClientRequest IncomingMessage OutgoingMessage Server ServerResponse',
  http2: 'Http2ServerRequest Http2ServerResponse', https: 'Agent Server',
  inspector: 'Session', 'inspector/promises': 'Session', net: 'Server Socket Stream',
  readline: 'Interface', 'readline/promises': 'Interface', repl: 'REPLServer',
  stream: '- Duplex EventEmitter PassThrough Readable Stream Transform Writable',
  tls: 'Server TLSSocket', tty: 'ReadStream WriteStream', worker_threads: 'Worker',
  zlib: 'BrotliCompress BrotliDecompress Deflate DeflateRaw Gunzip Gzip Inflate InflateRaw Unzip ZstdCompress ZstdDecompress',
}

async function eventKeys(require, paths) {
  const assert = require('node:assert/strict')
  const events = require('node:events')
  const warnings = new Map()
  function record(warning) {
    if (warning.name === 'MaxListenersExceededWarning') warnings.set(warning.target, warning)
  }
  process.on('warning', record)
  try {
    for (const path of paths) {
      const [id, key] = path.split('.')
      const api = require(id)
      const Type = key ? api[key] : api
      const target = new EventTarget()
      const maximum = Type.kMaxEventTargetListeners
      const warned = Type.kMaxEventTargetListenersWarned
      events.setMaxListeners(1, target)
      assert.equal(target[maximum], 1)
      assert.equal(target[warned], false)
      const listener = () => {}
      target.addEventListener('value', listener)
      target.addEventListener('value', listener)
      assert.equal(target[warned], false)
      target.addEventListener('value', listener, { capture: true })
      assert.equal(target[warned], true)
      events.setMaxListeners(3, target)
      assert.equal(target[maximum], 3)
      assert.equal(target[warned], false)

      const emitter = new events.EventEmitter({ captureRejections: true })
      const reason = new Error('sample')
      const seen = []
      emitter.once(Type.errorMonitor, error => seen.push(error))
      emitter.once('error', error => seen.push(error))
      emitter.emit('error', reason)
      assert.deepEqual(seen, [reason, reason])
      const rejected = new Promise(resolve => {
        emitter[Type.captureRejectionSymbol] = (error, event, data) => resolve([error, event, data])
      })
      emitter.once('work', async () => { throw reason })
      emitter.emit('work', path)
      assert.deepEqual(await rejected, [reason, 'work', path])
      const warning = warnings.get(target)
      assert.equal(warning.type, 'value')
      assert.equal(warning.count, 2)
    }
    assert.equal(warnings.size, paths.length)
  } finally {
    process.off('warning', record)
  }
  return 'ok'
}

function eventCases() {
  const cases = []
  const paths = Object.entries(receivers).flatMap(([module, types]) =>
    types.split(' ').map(type => 'node:' + module + (type === '-' ? '' : '.' + type)))
  for (let i = 0; i < paths.length; i += 15) {
    const batch = paths.slice(i, i + 15)
    const checks = { 'node:events.setMaxListeners': 'call' }
    for (const path of batch) {
      checks[path + '.kMaxEventTargetListeners'] = 'value'
      checks[path + '.kMaxEventTargetListenersWarned'] = 'value'
      checks[path + '.errorMonitor'] = 'event'
      checks[path + '.captureRejectionSymbol'] = 'event'
    }
    cases.push(sample('event-symbols-' + i, eventKeys, batch, checks))
  }
  return cases
}

// 对同一平台的实际编号做反查和信号退出码转换，不投递信号，也不跨平台比较数字。
function osValues(require, { errors, signals }) {
  const assert = require('node:assert/strict')
  const os = require('node:os').constants
  const names = require('node:constants')
  const util = require('node:util')
  const map = util.getSystemErrorMap()
  for (const name of errors) {
    assert.equal(util.getSystemErrorName(-os.errno[name]), name)
    assert.equal(map.get(-names[name])[0], name)
  }
  for (const name of signals) {
    const status = util.convertProcessSignalToExitCode(name)
    assert.equal(status - 128, os.signals[name])
    assert.equal(status - 128, names[name])
  }
  return 'ok'
}

function osCase() {
  // 仅选能在参考端反查为原名的 errno；共享编号的其他别名不据此登记。
  const errors = Object.keys(constants.errno).filter(key => getSystemErrorName(-constants.errno[key]) === key)
  const signals = Object.keys(constants.signals).filter(key => key !== 'SIGINFO')
  const checks = {
    'node:util.getSystemErrorName': 'call', 'node:util.getSystemErrorMap': 'call',
    'node:util.convertProcessSignalToExitCode': 'call',
  }
  for (const [group, fields] of [['errno', errors], ['signals', signals]]) {
    for (const key of fields) {
      checks['node:constants.' + key] = 'value'
      checks['node:os.constants.' + group + '.' + key] = 'value'
    }
  }
  return sample('system-codes', osValues, { errors, signals }, checks, {
    measurement: { node: '参考平台错误码和信号编号', android: 'Android 自身错误码和信号编号，仅验证本端反查与转换' },
  })
}

// 文件操作用所在卷的打开标志。比较可读回的内容、重复创建失败和真实目录项类型。
function fileFlags(require) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const flags = fs.constants
  const dir = fs.mkdtempSync('flag-')
  const file = dir + '/data'
  const copy = dir + '/copy'
  const link = dir + '/alias'
  function withFile(mode, action) {
    const fd = fs.openSync(file, mode)
    try {
      action(fd)
    } finally {
      fs.closeSync(fd)
    }
  }
  try {
    const create = flags.O_CREAT | flags.O_EXCL | flags.O_WRONLY
    withFile(create, fd => assert.equal(fs.writeSync(fd, 'first'), 5))
    assert.throws(() => withFile(create, () => {}), { code: 'EEXIST' })
    withFile(flags.O_WRONLY | flags.O_APPEND, fd => fs.writeSync(fd, '-second'))
    withFile(flags.O_RDONLY, fd => assert.equal(fs.readFileSync(fd, 'utf8'), 'first-second'))
    withFile(flags.O_RDWR | flags.O_TRUNC, fd => {
      assert.equal(fs.fstatSync(fd).size, 0)
      fs.writeSync(fd, 'ok')
      const bytes = Buffer.alloc(2)
      assert.equal(fs.readSync(fd, bytes, 0, 2, 0), 2)
      assert.equal(bytes.toString(), 'ok')
    })
    fs.symlinkSync('data', link)
    assert.equal(fs.statSync(dir).mode & flags.S_IFMT, flags.S_IFDIR)
    assert.equal(fs.statSync(file).mode & flags.S_IFMT, flags.S_IFREG)
    assert.equal(fs.lstatSync(link).mode & flags.S_IFMT, flags.S_IFLNK)
    assert.throws(() => fs.openSync(link, flags.O_RDONLY | flags.O_NOFOLLOW), { code: 'ELOOP' })
    assert.throws(() => withFile(flags.O_RDONLY | flags.O_DIRECTORY, () => {}), { code: 'ENOTDIR' })
    fs.copyFileSync(file, copy, flags.COPYFILE_EXCL)
    assert.equal(fs.readFileSync(copy, 'utf8'), 'ok')
    assert.throws(() => fs.copyFileSync(file, copy, flags.UV_FS_COPYFILE_EXCL), { code: 'EEXIST' })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return 'ok'
}

export function valueReviewCases() {
  const keys = ['O_CREAT', 'O_EXCL', 'O_WRONLY', 'O_APPEND', 'O_RDONLY', 'O_RDWR', 'O_TRUNC',
    'O_NOFOLLOW', 'O_DIRECTORY', 'S_IFMT', 'S_IFDIR', 'S_IFREG', 'S_IFLNK', 'COPYFILE_EXCL', 'UV_FS_COPYFILE_EXCL']
  return [
    ...eventCases(), osCase(),
    sample('file-flags', fileFlags, {}, Object.fromEntries(keys.map(key => ['node:fs.constants.' + key, 'value'])), {
      mode: 'memory',
    }),
  ]
}
