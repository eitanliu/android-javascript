import { asyncWrapProviders } from 'node:async_hooks'
import { constants as fileFlags } from 'node:fs'
import { constants as http2 } from 'node:http2'
import { constants } from 'node:perf_hooks'
import zlib from 'node:zlib'

// 只核验声明中与锁定版公开导出相符的名称。提供者编号随构建变化，不能沿用类型文件中的枚举位置。
const providers = [
  'CHECKPRIMEREQUEST', 'CIPHERREQUEST', 'DERIVEBITSREQUEST', 'DIRHANDLE', 'DNSCHANNEL', 'ELDHISTOGRAM',
  'FILEHANDLE', 'FILEHANDLECLOSEREQ', 'FSEVENTWRAP', 'FSREQCALLBACK', 'FSREQPROMISE', 'GETADDRINFOREQWRAP',
  'GETNAMEINFOREQWRAP', 'HASHREQUEST', 'HEAPSNAPSHOT', 'HTTP2PING', 'HTTP2SESSION', 'HTTP2SETTINGS',
  'HTTP2STREAM', 'HTTPCLIENTREQUEST', 'HTTPINCOMINGMESSAGE', 'JSSTREAM', 'JSUDPWRAP', 'KEYEXPORTREQUEST',
  'KEYGENREQUEST', 'KEYPAIRGENREQUEST', 'MESSAGEPORT', 'NONE', 'PBKDF2REQUEST', 'PIPECONNECTWRAP',
  'PIPESERVERWRAP', 'PIPEWRAP', 'PROCESSWRAP', 'PROMISE', 'QUERYWRAP', 'RANDOMBYTESREQUEST',
  'RANDOMPRIMEREQUEST', 'SCRYPTREQUEST', 'SHUTDOWNWRAP', 'SIGINTWATCHDOG', 'SIGNALWRAP', 'SIGNREQUEST',
  'STATWATCHER', 'STREAMPIPE', 'TCPCONNECTWRAP', 'TCPSERVERWRAP', 'TCPWRAP', 'TLSWRAP', 'TTYWRAP',
  'UDPSENDWRAP', 'UDPWRAP', 'VERIFYREQUEST', 'WORKER', 'WORKERHEAPSNAPSHOT', 'WRITEWRAP', 'ZLIB',
]
const metrics = [
  'FLAGS_ALL_AVAILABLE_GARBAGE', 'FLAGS_ALL_EXTERNAL_MEMORY', 'FLAGS_CONSTRUCT_RETAINED', 'FLAGS_FORCED',
  'FLAGS_NO', 'FLAGS_SCHEDULE_IDLE', 'FLAGS_SYNCHRONOUS_PHANTOM_PROCESSING', 'INCREMENTAL', 'MAJOR', 'MINOR',
  'MINOR_MARK_SWEEP', 'WEAKCB',
].map(name => 'NODE_PERFORMANCE_GC_' + name)

function verify(require, moduleId, field, expected) {
  const assert = require('node:assert/strict')
  const receiver = require(moduleId)[field]
  for (const [key, value] of expected) {
    assert.equal(receiver[key], value, key)
    assert.deepEqual(Object.getOwnPropertyDescriptor(receiver, key), {
      value, writable: false, enumerable: true, configurable: false,
    }, key)
  }
  return 'ok'
}

function sample(name, moduleId, field, reference, keys) {
  const id = 'behavior/nested-constants-' + name
  const expected = keys.map(key => {
    if (!Object.hasOwn(reference, key) || !Number.isSafeInteger(reference[key])) {
      throw Error('Missing Node.js constant ' + moduleId + '.' + field + '.' + key)
    }
    return [key, reference[key]]
  })
  const apis = keys.map(key => moduleId + '.' + field + '.' + key)
  return {
    id, filename: id + '.cjs', category: 'behavior', modules: [moduleId], apis,
    sourceVerificationTypes: Object.fromEntries(apis.map(path => [path, 'value'])),
    source: 'return (' + verify + ')(require, ...' + JSON.stringify([moduleId, field, expected]) + ')',
  }
}

// 资料名称缺席与常量值相符分别报告。平台提供此名称时返回实际值，不能把该分支计作两端均缺席。
function presence(require, moduleId, field, key) {
  const assert = require('node:assert/strict')
  const api = require(moduleId)
  const receiver = field ? api[field] : api
  if (key in receiver) {
    assert.equal(Object.hasOwn(receiver, key), true)
    assert.ok(Number.isSafeInteger(receiver[key]))
    return 'present:' + receiver[key]
  }
  assert.equal(Object.getOwnPropertyDescriptor(receiver, key), undefined)
  assert.equal(receiver[key], undefined)
  return 'absent'
}

function absent(moduleId, field, reference, names) {
  return names.map(key => {
    const path = [moduleId, field, key].filter(Boolean).join('.')
    const category = moduleId === 'node:fs' ? 'platform' : 'behavior'
    const id = category + '/nested-constants-' + key.toLowerCase()
    return {
      id, filename: id + '.cjs', category, modules: [moduleId], apis: [path],
      sourceVerificationTypes: { [path]: key in reference ? 'value' : 'absent' },
      ...(category === 'platform' && { platformReason: '文件打开标志 ' + path + ' 按各端系统实际支持情况提供' }),
      source: 'return (' + presence + ')(require, ...' + JSON.stringify([moduleId, field, key]) + ')',
    }
  })
}

export function nestedConstantCases() {
  return [
    sample('async', 'node:async_hooks', 'asyncWrapProviders', asyncWrapProviders, providers),
    sample('performance', 'node:perf_hooks', 'constants', constants, metrics),
    ...absent('node:async_hooks', 'asyncWrapProviders', asyncWrapProviders, ['FIXEDSIZEBLOBCOPY']),
    ...absent('node:fs', 'constants', fileFlags, ['O_NOATIME']),
    ...absent('node:http2', 'constants', http2, ['HTTP_STATUS_UNORDERED_COLLECTION']),
    ...absent('node:zlib', '', zlib, ['Z_ASCII', 'Z_BINARY', 'Z_DEFLATED', 'Z_TEXT', 'Z_UNKNOWN']),
  ]
}
