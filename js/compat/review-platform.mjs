import constants from 'node:constants'
import { constants as osConstants } from 'node:os'
import { constants as fsConstants } from 'node:fs'
import { constants as cryptoConstants } from 'node:crypto'
import { constants as http2Constants } from 'node:http2'
import { readFileSync } from 'node:fs'

function review(name, verificationTypes, source, options = {}) {
  const apis = Object.keys(verificationTypes)
  const id = 'behavior/review-platform-' + name
  return {
    id, filename: id + '.cjs', category: 'behavior', ...options, apis, verifiedApis: apis, verificationTypes,
    modules: [...new Set(apis.map(key => key.split('.')[0]))], source,
  }
}

const entries = (prefix, type, keys) => Object.fromEntries(keys.map(key => [prefix + '.' + key, type]))

// 每次在所属平台重新比对独立入口，不把桌面 errno、信号编号或提供程序常量当成 Android 的值。
function constantAliases(require, pairs) {
  const assert = require('node:assert/strict')
  const table = require('node:constants')
  const os = require('node:os').constants
  const fs = require('node:fs').constants
  const crypto = require('node:crypto').constants
  assert.equal(Object.getPrototypeOf(os), null)
  assert.ok(Object.isFrozen(os.signals))
  assert.ok(Number.isInteger(os.UV_UDP_REUSEADDR))
  assert.equal(Object.isFrozen(table), true)
  for (const [group, path] of pairs) {
    const source = group === 'fs' ? fs : group === 'crypto' ? crypto : os[group]
    assert.equal(Object.getPrototypeOf(source), null, group)
    for (const name of path) {
      assert.ok(Object.hasOwn(table, name), name)
      assert.ok(Object.hasOwn(source, name), group + '.' + name)
      const value = source[name]
      if (name === 'defaultCoreCipherList') {
        assert.equal(typeof value, 'string')
        assert.ok(value.length)
      } else assert.ok(Number.isInteger(value), name)
      assert.equal(value, table[name], name)
    }
  }
  return 'ok'
}

function constantCases() {
  const pairs = []
  const types = {
    'node:os.constants': 'value', 'node:os.constants.UV_UDP_REUSEADDR': 'value',
  }
  for (const [group, source] of [
    ['fs', fsConstants], ['crypto', cryptoConstants],
    ...['dlopen', 'signals', 'errno', 'priority'].map(group => [group, osConstants[group]]),
  ]) {
    const prefix = group === 'crypto' || group === 'fs' ? 'node:' + group + '.constants' : 'node:os.constants.' + group
    types[prefix] = 'value'
    // Android 不定义 SIGINFO，缺失状态由公开清单和独立边界用例保留。
    const keys = Object.keys(source).filter(key =>
      key !== 'SIGINFO' && key !== 'defaultCipherList' && Object.hasOwn(constants, key))
    pairs.push([group, keys])
    Object.assign(types, entries(prefix, 'value', keys), entries('node:constants', 'value', keys))
  }
  const fields = Object.getOwnPropertyNames(http2Constants)
    .map(key => [key, http2Constants[key]])
    .filter(([, value]) => ['number', 'string'].includes(typeof value))
  return [
    review('constant-aliases', types,
      'return (' + constantAliases.toString() + ')(require,' + JSON.stringify(pairs) + ')', {
        measurement: { node: 'Node.js 运行平台内部常量关系', android: 'Android 平台内部常量关系' },
      }),
    review('http2-constants', {
      'node:http2.constants': 'value',
      ...entries('node:http2.constants', 'value', fields.map(([name]) => name)),
    }, [
      "const assert = require('node:assert/strict')",
      "const { constants } = require('node:http2')",
      'for (const [name, value] of ' + JSON.stringify(fields) + ') {',
      '  assert.equal(constants[name], value, name)',
      '}',
      "return 'ok'",
    ].join('\n')),
  ]
}

function accountEncoding(require) {
  const assert = require('node:assert/strict')
  const os = require('node:os')
  const info = os.userInfo()
  assert.deepEqual(Object.keys(info), ['uid', 'gid', 'username', 'homedir', 'shell'])
  for (const encoding of ['buffer', 'BUFFER', 'BuFfEr', 'hex', 'base64', 'base64url', 'latin1', 'utf8', 'invalid', null]) {
    let reads = 0
    const result = os.userInfo({ get encoding() { reads++; return encoding } })
    assert.equal(reads, 1)
    assert.equal(result.uid, info.uid)
    assert.equal(result.gid, info.gid)
    for (const field of ['username', 'homedir', 'shell']) {
      const raw = info[field]
      if (raw === null) assert.equal(result[field], null)
      else if (encoding?.toLowerCase() === 'buffer') {
        assert.ok(Buffer.isBuffer(result[field]))
        assert.equal(result[field].equals(Buffer.from(raw)), true)
        result[field].fill(0)
      } else {
        const expected = Buffer.isEncoding(encoding) ? Buffer.from(raw).toString(encoding) : raw
        assert.ok(result[field] === expected, 'incorrect ' + field + ' encoding')
      }
    }
  }
  return 'ok'
}

function platformQueries(require, strings, numbers) {
  const assert = require('node:assert/strict')
  const os = require('node:os')
  const env = process.env
  const original = { HOME: env.HOME, TMPDIR: env.TMPDIR }
  try {
    env.HOME = '/tmp/example-home'
    env.TMPDIR = '/tmp/example-dir/'
    assert.equal(os.homedir(), env.HOME)
    assert.equal(os.tmpdir(), '/tmp/example-dir')
    assert.equal(os.platform(), process.platform)
    assert.equal(os.arch(), process.arch)
    assert.equal(os.endianness(), new Uint8Array(new Uint16Array([1]).buffer)[0] ? 'LE' : 'BE')
    for (const key of strings) {
      const obtained = os[key]()
      assert.equal(typeof obtained, 'string')
      assert.equal(os[key][Symbol.toPrimitive]('string'), obtained)
      assert.equal(String(os[key]), obtained)
    }
    for (const key of numbers) {
      const value = os[key]()
      assert.ok(Number.isFinite(value) && value >= 0)
      const primitive = os[key][Symbol.toPrimitive]('number')
      assert.ok(Number.isFinite(primitive) && primitive >= 0)
      if (key === 'uptime') assert.ok(primitive >= value)
      if (key === 'availableParallelism') assert.ok(Number.isInteger(value) && value >= 1)
    }
    assert.equal(os.EOL, '\n')
    assert.equal(os.devNull, '/dev/null')
    assert.ok(Number.isSafeInteger(process.constrainedMemory()) && process.constrainedMemory() >= 0)
    assert.equal(os.getPriority(), os.getPriority(process.pid))
    assert.ok(Array.isArray(os.cpus()))
    assert.equal(os.loadavg().length, 3)
    assert.ok(os.loadavg().every(Number.isFinite))
    const interfaces = os.networkInterfaces()
    for (const addresses of Object.values(interfaces)) {
      assert.ok(Array.isArray(addresses))
      for (const item of addresses) {
        assert.equal(typeof item.address, 'string')
        assert.equal(typeof item.internal, 'boolean')
      }
    }
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
  }
  return 'ok'
}

// 不设置任何合法身份或优先级。在所有模式都应先拒绝这些无效参数。
function invalidCredentials(require) {
  const assert = require('node:assert/strict')
  const os = require('node:os')
  const process = require('node:process')
  function invalid(fn, message) {
    assert.throws(fn, { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE', message })
  }
  function range(fn, field, bounds, value) {
    assert.throws(fn, {
      name: 'RangeError', code: 'ERR_OUT_OF_RANGE',
      message: 'The value of "' + field + '" is out of range. It must be ' + bounds + '. Received ' + value,
    })
  }
  for (const name of ['setuid', 'seteuid', 'setgid', 'setegid']) {
    invalid(() => process[name]({}), 'The "id" argument must be one of type number or string. Received an instance of Object')
    range(() => process[name](-1), 'id', '>= 0 && <= 4294967295', -1)
    range(() => process[name](1.2), 'id', 'an integer', 1.2)
  }
  invalid(() => process.initgroups(null), 'The "user" argument must be one of type number or string. Received null')
  invalid(() => process.initgroups(0, {}), 'The "extraGroup" argument must be one of type number or string. Received an instance of Object')
  invalid(() => process.setgroups(true), 'The "groups" argument must be an instance of Array. Received type boolean (true)')
  invalid(() => process.setgroups([0, null]), 'The "groups[1]" argument must be one of type number or string. Received null')
  invalid(() => os.getPriority('0'), 'The "pid" argument must be of type number. Received type string (\'0\')')
  range(() => os.setPriority(20), 'priority', '>= -20 && <= 19', 20)
  range(() => os.setPriority(0, 1.5), 'priority', 'an integer', 1.5)
  assert.throws(() => os.getPriority(-1), {
    code: 'ERR_SYSTEM_ERROR', name: 'SystemError', syscall: 'uv_os_getpriority',
    message: 'A system error occurred: uv_os_getpriority returned EINVAL (invalid argument)',
  })
  return 'ok'
}

// 仅在明确标记为禁用的 Worker 入口检查拒绝。主进程不调用 abort 或任何身份修改接口。
async function workerRestrictions(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const { Worker } = require('node:worker_threads')
  const child = new Worker([
    "const { parentPort, isMainThread } = require('node:worker_threads')",
    "const assert = require('node:assert/strict')",
    'assert.equal(isMainThread, false)',
    "for (const name of ['abort', 'chdir', 'setuid', 'setgid', 'seteuid', 'setegid', 'initgroups', 'setgroups']) {",
    '  const method = process[name]',
    '  assert.equal(method.disabled, true)',
    '  assert.equal(method.length, 0)',
    "  assert.throws(() => method(), { name: 'TypeError', code: 'ERR_WORKER_UNSUPPORTED_OPERATION',",
    "    message: 'process.' + name + '() is not supported in workers' })",
    '}',
    'const mask = process.umask()',
    'assert.ok(Number.isInteger(mask))',
    'assert.equal(process.umask(undefined), mask)',
    "assert.throws(() => process.umask(mask), { code: 'ERR_WORKER_UNSUPPORTED_OPERATION',",
    "  message: 'Setting process.umask() is not supported in workers' })",
    "parentPort.postMessage('ok')",
  ].join('\n'), { eval: true })
  try {
    const exit = once(child, 'exit')
    assert.deepEqual(await once(child, 'message'), ['ok'])
    assert.deepEqual(await exit, [0])
    return 'ok'
  } finally {
    await child.terminate()
  }
}

export function platformReviewCases() {
  const strings = ['arch', 'machine', 'endianness', 'homedir', 'hostname', 'platform', 'release', 'tmpdir', 'type', 'version']
  const numbers = ['availableParallelism', 'freemem', 'totalmem', 'uptime']
  const owner = readFileSync(new URL('../test/host-contracts/process-query.js', import.meta.url), 'utf8')
  const encoding = '(' + accountEncoding.toString() + ')(require)'
  return [
    ...constantCases(),
    review('os', {
      'node:process.constrainedMemory': 'call',
      ...entries('node:os', 'call', [...strings, ...numbers, 'cpus', 'loadavg', 'networkInterfaces', 'getPriority']),
      ...entries('node:os', 'call', [...strings, ...numbers].map(key => key + '[Symbol.toPrimitive]')),
      ...entries('node:os', 'value', ['EOL', 'devNull']),
    }, 'return (' + platformQueries.toString() + ')(require,' + JSON.stringify(strings) + ',' + JSON.stringify(numbers) + ')', {
      measurement: { node: '参考系统返回类型、转换及本进程优先级', android: '系统或会话可见值，未授权的资源与网卡列表不披露' },
    }),
    review('user-encoding', { 'node:os.userInfo': 'call' }, 'return ' + encoding, {
      measurement: { node: '原生账号字段的编码转换', android: '会话默认身份字段的编码转换' },
    }),
    review('invalid-identity', {
      ...entries('node:process', 'error', ['initgroups', 'setgroups', 'setuid', 'setgid', 'seteuid', 'setegid']),
      'node:os.setPriority': 'error',
    }, 'return (' + invalidCredentials.toString() + ')(require)'),
    review('worker-restrictions', {
      ...entries('node:process', 'error', ['abort', 'chdir', 'initgroups', 'setgroups', 'setuid', 'setgid', 'seteuid', 'setegid']),
      'node:process.umask': 'call',
    }, 'return await (' + workerRestrictions.toString() + ')(require)', {
      measurement: { node: '只读 Worker 进程状态', android: '独立 Worker 会话，未进入宿主身份或调度调用' },
    }),
    review('app-usage', {
      ...entries('node:process', 'call', ['getuid', 'getgid', 'geteuid', 'getegid', 'getgroups', 'memoryUsage',
        'memoryUsage.rss', 'cpuUsage', 'threadCpuUsage', 'resourceUsage', 'availableMemory']),
      'node:process.report': 'getter', 'node:os.userInfo': 'call',
    }, owner + '\nreturn ' + encoding, {
      mode: 'app-usage',
      measurement: { node: 'Node.js 参考进程及当前线程', android: 'Android 宿主应用身份、进程资源、Java 堆及应用主线程' },
    }),
  ]
}
