import constants from 'node:constants'
import { runtimeVersion } from './protocol.mjs'

// 已有异步加载器用例在独立线程初始化数据，并核对后续加载器看到的是初始化后的副本。
export function attachHookReceiverEvidence(cases) {
  const api = 'node:module.initialize'
  return cases.map(test => test.id !== 'integration/parity-module-register' ? test : {
    ...test,
    apis: [...new Set([...test.apis, api])],
    sourceVerificationTypes: { ...test.sourceVerificationTypes, [api]: 'callback' },
  })
}

function sample(name, operations, fn, input, options = {}) {
  const apis = Object.keys(operations)
  return {
    id: (options.category ?? 'behavior') + '/' + name,
    filename: name + '.cjs',
    category: 'behavior',
    modules: [...new Set(apis.map(api => api.split('.')[0]))],
    apis,
    sourceVerificationTypes: operations,
    source: 'return (' + fn + ')(require, ' + JSON.stringify(input) + ')',
    ...options,
  }
}

// 只观察真正调度的 Timeout。钩子内记录顺序，在钩子外断言，避免原生回调抛错导致进程退出。
async function timerHooks(require) {
  const assert = require('node:assert/strict')
  const hooks = require('node:async_hooks')
  const events = []
  let armed = false
  let timer, resource, timerId, triggerId, callbackId, receiver
  const hook = hooks.createHook({
    init(id, type, trigger, owner) {
      if (armed && type === 'Timeout') {
        timerId = id
        triggerId = trigger
        resource = owner
        events.push('init')
      }
    },
    before(id) {
      if (id === timerId) events.push('before')
    },
    after(id) {
      if (id === timerId) events.push('after')
    },
    destroy(id) {
      if (id === timerId) events.push('destroy')
    },
  }).enable()
  try {
    const parent = hooks.executionAsyncId()
    await new Promise(resolve => {
      armed = true
      timer = setTimeout(function () {
        callbackId = hooks.executionAsyncId()
        receiver = this
        events.push('timer')
        resolve()
      }, 1)
      armed = false
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(events, ['init', 'before', 'timer', 'after', 'destroy'])
    assert.equal(resource, timer)
    assert.equal(receiver, timer)
    assert.equal(triggerId, parent)
    assert.equal(callbackId, timerId)
    return events
  } finally {
    hook.disable()
    clearTimeout(timer)
  }
}

const platformConstants = [
  'O_NOATIME', 'RTLD_DEEPBIND',
  'WSAEACCES', 'WSAEADDRINUSE', 'WSAEADDRNOTAVAIL', 'WSAEAFNOSUPPORT', 'WSAEALREADY', 'WSAEBADF',
  'WSAECANCELLED', 'WSAECONNABORTED', 'WSAECONNREFUSED', 'WSAECONNRESET', 'WSAEDESTADDRREQ',
  'WSAEDISCON', 'WSAEDQUOT', 'WSAEFAULT', 'WSAEHOSTDOWN', 'WSAEHOSTUNREACH', 'WSAEINPROGRESS',
  'WSAEINTR', 'WSAEINVAL', 'WSAEINVALIDPROCTABLE', 'WSAEINVALIDPROVIDER', 'WSAEISCONN', 'WSAELOOP',
  'WSAEMFILE', 'WSAEMSGSIZE', 'WSAENAMETOOLONG', 'WSAENETDOWN', 'WSAENETRESET', 'WSAENETUNREACH',
  'WSAENOBUFS', 'WSAENOMORE', 'WSAENOPROTOOPT', 'WSAENOTCONN', 'WSAENOTEMPTY', 'WSAENOTSOCK',
  'WSAEOPNOTSUPP', 'WSAEPFNOSUPPORT', 'WSAEPROCLIM', 'WSAEPROTONOSUPPORT', 'WSAEPROTOTYPE',
  'WSAEPROVIDERFAILEDINIT', 'WSAEREFUSED', 'WSAEREMOTE', 'WSAESHUTDOWN', 'WSAESOCKTNOSUPPORT',
  'WSAESTALE', 'WSAETIMEDOUT', 'WSAETOOMANYREFS', 'WSAEUSERS', 'WSAEWOULDBLOCK', 'WSANOTINITIALISED',
  'WSASERVICE_NOT_FOUND', 'WSASYSCALLFAILURE', 'WSASYSNOTREADY', 'WSATYPE_NOT_FOUND',
  'WSAVERNOTSUPPORTED', 'WSA_E_CANCELLED', 'WSA_E_NO_MORE',
]

function missing(require, paths) {
  const assert = require('node:assert/strict')
  for (const path of paths) {
    const [module, ...parts] = path.split('.')
    const name = parts.pop()
    const owner = parts.reduce((object, key) => object[key], require(module))
    assert.equal(name in owner, false, path)
    assert.equal(owner[name], undefined, path)
  }
  return paths.length
}

function directFlag(require) {
  const assert = require('node:assert/strict')
  const constants = require('node:constants')
  const fs = require('node:fs')
  const promises = require('node:fs/promises')
  const available = Object.hasOwn(constants, 'O_DIRECT')
  assert.equal(available, Object.hasOwn(fs.constants, 'O_DIRECT'))
  assert.equal(available, Object.hasOwn(promises.constants, 'O_DIRECT'))
  if (available) {
    assert.ok(Number.isInteger(constants.O_DIRECT) && constants.O_DIRECT > 0)
    assert.equal(constants.O_DIRECT, fs.constants.O_DIRECT)
    assert.equal(constants.O_DIRECT, promises.constants.O_DIRECT)
  }
  return { available, value: constants.O_DIRECT ?? null }
}

function releaseVersion(require, expected) {
  const assert = require('node:assert/strict')
  const process = require('node:process')
  assert.equal(process.version, expected)
  assert.equal(process.versions.node, expected.slice(1))
  return process.versions.node
}

// 每种顺序在单独会话中执行。只比较公开导出及描述符，不记录套件内容。
function constantsOrder(require, first) {
  require('node:' + first)
  const constants = require('node:constants')
  const assert = require('node:assert/strict')
  const field = Object.getOwnPropertyDescriptor(constants, 'defaultCipherList')
  const crypto = require('node:crypto')
  assert.equal(require('constants'), constants)
  assert.ok(Object.isFrozen(constants))
  if (first === 'constants') {
    assert.equal(field, undefined)
    assert.equal('defaultCipherList' in constants, false)
  } else {
    assert.equal(typeof field.value, 'string')
    assert.equal(field.value, crypto.constants.defaultCipherList)
    assert.deepEqual([field.enumerable, field.configurable, field.writable], [true, false, false])
  }
  return Boolean(field)
}

export function hookReceiverCases() {
  const hooks = ['init', 'before', 'after', 'destroy'].map(key => ['node:async_hooks.AsyncHook.prototype.' + key, 'callback'])
  const absent = platformConstants.filter(key => !(key in constants)).map(key => 'node:constants.' + key)
  if (!('http_parser' in process.versions)) absent.push('node:process.versions.http_parser')
  if (!('libUrl' in process.release)) absent.push('node:process.release.libUrl')
  return [
    ...['constants', 'crypto', 'tls', 'https', 'http2'].map(first => sample('constants-after-' + first, {
      'node:constants.defaultCipherList': first === 'constants' ? 'absent' : 'value',
    }, constantsOrder, first, { modules: [...new Set(['node:constants', 'node:crypto', 'node:' + first])] })),
    sample('timeout-hook-callbacks', Object.fromEntries(hooks), timerHooks),
    sample('conditional-constants', Object.fromEntries(absent.map(path => [path, 'absent'])), missing, absent),
    sample('direct-flag', {
      'node:constants.O_DIRECT': 'value',
      'node:fs.constants.O_DIRECT': 'value',
      'node:fs/promises.constants.O_DIRECT': 'value',
    }, directFlag, null, {
      category: 'platform',
      platformReason: 'O_DIRECT 由操作系统提供，两端分别核对本平台 fs.constants 的导出和实际数值。',
    }),
    sample('release-node-version', { 'node:process.versions.node': 'value' }, releaseVersion, runtimeVersion, {
      mode: 'node-release-metadata',
    }),
  ]
}
