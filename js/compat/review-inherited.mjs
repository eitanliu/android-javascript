// 每个入口均在独立测试会话中使用，事件构造器别名也从被测模块的指定属性取得。
function sample(name, modules, checks, run, args, mode) {
  const id = 'behavior/inherited-' + name
  const apis = Object.keys(checks)
  return {
    id, filename: id + '.cjs', category: 'behavior', mode, modules, apis, verifiedApis: apis,
    verificationTypes: checks, source: 'return await (' + run.toString() + ')(require, ' + JSON.stringify(args) + ')',
  }
}

const aliases = {
  'node:child_process': ['ChildProcess'],
  'node:cluster': ['Worker'],
  'node:fs': ['FileReadStream', 'FileWriteStream', 'ReadStream', 'Utf8Stream', 'WriteStream'],
  'node:inspector': ['Session'],
  'node:inspector/promises': ['Session'],
  'node:worker_threads': ['Worker'],
}

const networkAliases = {
  'node:net': ['Server', 'Socket', 'Stream'],
  'node:tls': ['Server', 'TLSSocket'],
}

async function constructors(require, { types, settings }) {
  const assert = require('node:assert/strict')
  const events = require('node:events')
  for (const [moduleId, names] of Object.entries(types)) {
    const api = require(moduleId)
    for (const name of names) {
      const Type = api[name]
      const event = Symbol(name)
      const max = Type.defaultMaxListeners
      const capture = Type.captureRejections
      let bus
      if (settings) {
        assert.equal(capture, false)
        assert.equal(max, events.defaultMaxListeners)
        try {
          Type.defaultMaxListeners = max + 7
          Type.captureRejections = true
          assert.equal(Type.defaultMaxListeners, max + 7)
          assert.equal(Type.captureRejections, true)
          assert.equal(events.captureRejections, true)
          bus = new Type.EventEmitter()
          assert.equal(bus.getMaxListeners(), max + 7)
        } finally {
          Type.captureRejections = capture
          Type.defaultMaxListeners = max
        }
        assert.equal(events.captureRejections, capture)
        assert.equal(events.defaultMaxListeners, max)
      } else {
        bus = new Type.EventEmitter()
      }
      assert.ok(bus instanceof events.EventEmitter)
      const delivered = []
      bus.once(event, function (value) {
        assert.equal(this, bus)
        delivered.push(value)
      })
      assert.equal(bus.emit(event, name), true)
      assert.equal(bus.emit(event, 'extra'), false)
      assert.deepEqual(delivered, [name])
      if (settings) {
        // 恢复默认值后，已创建的实例仍按创建时的配置处理异步监听器的拒绝。
        const reason = new Error('rejected')
        const rejected = new Promise(resolve => {
          bus[events.captureRejectionSymbol] = function (error, key, arg) {
            resolve([this, error, key, arg])
          }
        })
        bus.once(event, async () => { throw reason })
        assert.equal(bus.emit(event, 7), true)
        assert.deepEqual(await rejected, [bus, reason, event, 7])
      }
    }
  }
  return 'ok'
}

function emitterCase(name, types, settings, mode) {
  const checks = {}
  for (const [moduleId, names] of Object.entries(types)) {
    for (const type of names) {
      const path = moduleId + '.' + type
      checks[path + '.EventEmitter'] = 'constructor'
      if (settings) {
        checks[path + '.captureRejections'] = 'setter'
        checks[path + '.defaultMaxListeners'] = 'setter'
      }
    }
  }
  return sample(name, Object.keys(types), checks, constructors, { types, settings }, mode)
}

function globals(require) {
  const assert = require('node:assert/strict')
  const root = globalThis
  for (const name of ['Buffer', 'process', 'performance']) {
    const descriptor = Object.getOwnPropertyDescriptor(root, name)
    const current = root[name]
    assert.equal(descriptor.get.call(root), current)
    assert.equal(typeof descriptor.set, 'function')
    const replacement = { name }
    let observed
    // 替换期间不调用其他库、不进入异步任务；恢复后再做断言。
    try {
      root[name] = replacement
      observed = root[name]
    } finally {
      root[name] = current
    }
    assert.equal(observed, replacement)
    assert.equal(root[name], current)
  }
  assert.equal(root.Buffer.from('abc').toString(), 'abc')
  assert.equal(root.process, require('node:process'))
  assert.equal(typeof root.performance.now(), 'number')
  for (const name of ['crypto', 'navigator']) {
    const descriptor = Object.getOwnPropertyDescriptor(root, name)
    const current = descriptor.get.call(root)
    assert.equal(current, root[name])
    assert.equal(descriptor.set, undefined)
    Reflect.set(root, name, {})
    assert.equal(root[name], current)
  }
  assert.equal(root.crypto.subtle, require('node:crypto').subtle)
  assert.equal(root.navigator.languages[0], root.navigator.language)
  return 'ok'
}

function moduleSettings(require) {
  const assert = require('node:assert/strict')
  const mod = require('node:module')
  const sys = require('node:sys')
  for (const api of [mod, mod.Module]) {
    const saved = api.wrapper
    const previous = api.wrap('entry')
    assert.equal(previous, saved[0] + 'entry' + saved[1])
    try {
      const next = ['(function () { ', ' })']
      api.wrapper = next
      assert.equal(api.wrapper, next)
      assert.equal(api.wrap('entry'), '(function () { entry })')
    } finally {
      api.wrapper = saved
    }
    assert.equal(api.wrap('entry'), previous)
  }
  const depth = sys.inspect.defaultOptions.depth
  const input = { child: { value: 7 } }
  const original = sys.inspect(input)
  try {
    sys.inspect.defaultOptions = { depth: 0 }
    assert.equal(sys.inspect.defaultOptions.depth, 0)
    assert.equal(sys.inspect(input), '{ child: [Object] }')
  } finally {
    sys.inspect.defaultOptions = { depth }
  }
  assert.equal(sys.inspect(input), original)
  return 'ok'
}

function cipherList(require) {
  const assert = require('node:assert/strict')
  const { constants } = require('node:crypto')
  const descriptor = Object.getOwnPropertyDescriptor(constants, 'defaultCipherList')
  assert.equal(typeof descriptor.get, 'function')
  // 只核对本端默认列表。首次读取会将惰性访问器替换成数据属性，不改变 TLS 配置。
  try {
    const list = constants.defaultCipherList
    assert.equal(typeof list, 'string')
    assert.equal(list, require('node:tls').DEFAULT_CIPHERS)
    const cached = Object.getOwnPropertyDescriptor(constants, 'defaultCipherList')
    assert.equal(cached.value, list)
    assert.equal(cached.writable, true)
    assert.equal(cached.get, undefined)
  } finally {
    Object.defineProperty(constants, 'defaultCipherList', descriptor)
  }
  return 'ok'
}

async function fileAccess(require, names) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const io = fs.promises
  assert.equal(io, require('node:fs/promises'))
  const directory = await io.mkdtemp('accessors-')
  const file = directory + '/data'
  try {
    await io.writeFile(file, 'start')
    for (const key of ['F_OK', 'R_OK', 'W_OK', 'X_OK']) {
      const value = fs[key]
      assert.equal(value, fs.constants[key])
      assert.equal(Object.getOwnPropertyDescriptor(fs, key).set, undefined)
      await io.access(key === 'X_OK' ? directory : file, value)
    }
    for (const name of names) {
      const Type = fs[name]
      const promises = Type.promises
      assert.equal(promises, require('node:stream/promises'))
      const stream = new Type(file)
      const completed = promises.finished(stream)
      if (name.includes('Write')) {
        stream.end(name)
        await completed
        assert.equal(await io.readFile(file, 'utf8'), name)
      } else {
        const bytes = []
        stream.on('data', chunk => bytes.push(chunk))
        await completed
        assert.deepEqual(Buffer.concat(bytes), await io.readFile(file))
      }
    }
  } finally {
    await io.rm(directory, { recursive: true, force: true })
  }
  return 'ok'
}

export function inheritedReviewCases() {
  const streams = ['FileReadStream', 'FileWriteStream', 'ReadStream', 'WriteStream']
  const files = ['F_OK', 'R_OK', 'W_OK', 'X_OK', 'promises', ...streams.map(name => name + '.promises')]
  return [
    emitterCase('emitter-settings', aliases, true, 'default'),
    emitterCase('network-emitters', networkAliases, false, 'default'),
    sample('globals', ['global'], {
      'global.Buffer': 'setter', 'global.process': 'setter', 'global.performance': 'setter',
      'global.crypto': 'getter', 'global.navigator': 'getter',
    }, globals, null, 'default'),
    sample('module-settings', ['node:module', 'node:sys'], {
      'node:module.wrapper': 'setter', 'node:module.Module.wrapper': 'setter',
      'node:sys.inspect.defaultOptions': 'setter',
    }, moduleSettings, null, 'default'),
    sample('cipher-list', ['node:crypto'], {
      'node:crypto.constants.defaultCipherList': 'getter',
    }, cipherList, null, 'default'),
    sample('file-access', ['node:fs'], Object.fromEntries(files.map(key => ['node:fs.' + key, 'getter'])),
      fileAccess, streams, 'memory'),
  ]
}
