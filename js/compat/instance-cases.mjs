// 流钩子由使用者实现，断言由真实流生命周期触发，不把文档短路径当作 stream 模块函数。
async function readable(require) {
  const assert = require('node:assert/strict')
  const stream = require('node:stream')
  const { once } = require('node:events')
  const log = []
  class Input extends stream.Readable {
    _construct(done) {
      log.push('construct')
      done()
    }
    _read(size) {
      assert.ok(Number.isInteger(size) && size > 0)
      log.push('read')
      this.push('one')
      this.push(null)
    }
    _destroy(error, done) {
      assert.equal(error, null)
      log.push('destroy')
      done(error)
    }
  }
  for (const name of ['_construct', '_read', '_destroy']) assert.equal(Object.hasOwn(stream, name), false)
  const source = new Input()
  const closed = once(source, 'close')
  const chunks = []
  source.on('data', chunk => chunks.push(chunk))
  await closed
  assert.equal(Buffer.concat(chunks).toString(), 'one')
  assert.deepEqual(log, ['construct', 'read', 'destroy'])
  return 'ok'
}

async function writable(require) {
  const assert = require('node:assert/strict')
  const stream = require('node:stream')
  const { once } = require('node:events')
  const log = []
  class Output extends stream.Writable {
    _construct(done) {
      log.push('construct')
      done()
    }
    _write(data, encoding, done) {
      assert.equal(encoding, 'buffer')
      log.push('write:' + data)
      done()
    }
    _writev(entries, done) {
      assert.ok(entries.every(entry => entry.encoding === 'buffer'))
      log.push('writev:' + entries.map(entry => entry.chunk.toString()).join(''))
      done()
    }
    _final(done) {
      log.push('final')
      done()
    }
    _destroy(error, done) {
      assert.equal(error, null)
      log.push('destroy')
      done(error)
    }
  }
  for (const name of ['_construct', '_write', '_writev', '_final', '_destroy']) assert.equal(Object.hasOwn(stream, name), false)
  const output = new Output()
  const closed = once(output, 'close')
  await new Promise((resolve, reject) => output.write('one', error => error ? reject(error) : resolve()))
  output.cork()
  output.write('two')
  output.write('three')
  output.uncork()
  output.end()
  await closed
  assert.deepEqual(log, ['construct', 'write:one', 'writev:twothree', 'final', 'destroy'])
  return 'ok'
}

async function transform(require) {
  const assert = require('node:assert/strict')
  const stream = require('node:stream')
  const { buffer } = require('node:stream/consumers')
  class Upper extends stream.Transform {
    _transform(chunk, encoding, done) {
      assert.equal(encoding, 'buffer')
      done(null, chunk.toString().toUpperCase())
    }
    _flush(done) {
      done(null, '!')
    }
  }
  for (const name of ['_transform', '_flush']) assert.equal(Object.hasOwn(stream, name), false)
  const codec = new Upper()
  const result = buffer(codec)
  codec.write('a')
  codec.end('b')
  assert.equal((await result).toString(), 'AB!')
  return 'ok'
}

// allowHalfOpen 是可修改的实例数据。读取端结束时才按当时的值决定是否结束写入端。
async function halfOpen(require) {
  const assert = require('node:assert/strict')
  const { Duplex, PassThrough, Transform } = require('node:stream')
  const { once } = require('node:events')
  for (const Type of [Duplex, PassThrough, Transform]) {
    for (const allowHalfOpen of [false, true]) {
      const stream = new Type({ allowHalfOpen })
      try {
        assert.equal(Object.hasOwn(Type.prototype, 'allowHalfOpen'), false)
        assert.deepEqual(Object.getOwnPropertyDescriptor(stream, 'allowHalfOpen'), {
          value: allowHalfOpen, writable: true, enumerable: true, configurable: true,
        })
        stream.allowHalfOpen = !allowHalfOpen
        assert.equal(stream.allowHalfOpen, !allowHalfOpen)
      } finally {
        stream.destroy()
      }
    }
  }
  for (const open of [false, true]) {
    const writes = []
    const channel = new Duplex({
      allowHalfOpen: !open,
      read() {
        this.push(null)
      },
      write(chunk, encoding, done) {
        writes.push(chunk.toString())
        done()
      },
    })
    const closed = once(channel, 'close')
    channel.allowHalfOpen = open
    const ended = once(channel, 'end')
    channel.resume()
    await ended
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(channel.writableEnded, !open)
    if (open) channel.end('tail')
    await closed
    assert.deepEqual(writes, open ? ['tail'] : [])
  }
  return 'ok'
}

// ZlibBase 为公开文档中的基类，不由 node:zlib 直接导出。params 只在支持调参的 Deflate 上调用。
async function compression(require, names) {
  const assert = require('node:assert/strict')
  const zlib = require('node:zlib')
  const { Transform } = require('node:stream')
  const { buffer } = require('node:stream/consumers')
  assert.equal(Object.hasOwn(zlib, 'ZlibBase'), false)
  for (const name of names) {
    const codec = zlib['create' + name]()
    try {
      assert.ok(codec instanceof zlib[name])
      assert.ok(codec instanceof Transform)
      assert.equal(Object.hasOwn(codec, 'allowHalfOpen'), true)
      assert.equal(codec.allowHalfOpen, true)
      assert.equal(Object.hasOwn(codec, 'bytesWritten'), true)
      assert.equal(codec.bytesWritten, 0)
      let base = Object.getPrototypeOf(codec)
      while (base && base.constructor.name !== 'ZlibBase') base = Object.getPrototypeOf(base)
      assert.ok(base)
      for (const key of ['reset', 'flush', 'close']) assert.equal(codec[key], base[key])
    } finally {
      codec.destroy()
    }
  }
  const codec = zlib.createDeflate()
  assert.equal(codec.reset(), undefined)
  const output = buffer(codec)
  codec.write('abc')
  await new Promise((resolve, reject) => codec.flush(error => error ? reject(error) : resolve()))
  assert.equal(codec.bytesWritten, 3)
  await new Promise((resolve, reject) => {
    codec.params(1, zlib.constants.Z_DEFAULT_STRATEGY, error => error ? reject(error) : resolve())
  })
  codec.end('def')
  assert.equal(zlib.inflateSync(await output).toString(), 'abcdef')
  assert.equal(codec.bytesWritten, 6)
  const extra = zlib.createInflate()
  await new Promise(resolve => extra.close(resolve))
  assert.equal(extra.destroyed, true)
  return 'ok'
}

// Script 缓存只在同一会话、相同源码内复用。验证读写结果，不比较实现相关的缓存字节。
function script(require) {
  const assert = require('node:assert/strict')
  const { Script } = require('node:vm')
  const body = '20 + 22\n//# sourceMappingURL=memory.map'
  const first = new Script(body, { produceCachedData: true })
  for (const name of ['cachedData', 'cachedDataProduced', 'sourceMapURL']) {
    assert.ok(Object.hasOwn(first, name))
    assert.equal(Object.hasOwn(Script.prototype, name), false)
  }
  assert.equal(first.cachedDataProduced, true)
  assert.equal(first.sourceMapURL, 'memory.map')
  assert.ok(Buffer.isBuffer(first.cachedData) && first.cachedData.length > 0)
  assert.equal(first.cachedDataRejected, undefined)
  const loaded = new Script(body, { cachedData: first.cachedData })
  assert.equal(Object.hasOwn(loaded, 'cachedDataRejected'), true)
  assert.equal(loaded.cachedDataRejected, false)
  assert.equal(loaded.runInThisContext(), 42)
  const rejected = new Script('1 + 2', { cachedData: Buffer.alloc(2) })
  assert.equal(rejected.cachedDataRejected, true)
  assert.equal(rejected.runInThisContext(), 3)
  assert.equal(rejected.sourceMapURL, undefined)
  return 'ok'
}

// 两个版本均用自有的空模块和线性内存查参，不预打开目录或读取宿主环境。
function wasi(require) {
  const assert = require('node:assert/strict')
  const { WASI } = require('node:wasi')
  for (const [version, prefix] of [['preview1', 'wasi_snapshot_preview1'], ['unstable', 'wasi_unstable']]) {
    const instance = new WASI({ version, args: ['check', '中文'] })
    assert.equal(Object.hasOwn(WASI.prototype, 'wasiImport'), false)
    assert.ok(Object.hasOwn(instance, 'wasiImport'))
    const imports = instance.wasiImport
    assert.equal(instance.getImportObject()[prefix], imports)
    assert.throws(() => imports.args_sizes_get(0, 4), { code: 'ERR_WASI_NOT_STARTED' })
    const module = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))
    const memory = new WebAssembly.Memory({ initial: 1 })
    instance.finalizeBindings(new WebAssembly.Instance(module), { memory })
    assert.equal(imports.args_sizes_get(0, 4), 0)
    assert.deepEqual(Array.from(new Uint32Array(memory.buffer, 0, 2)), [2, 13])
    assert.equal(imports.args_get(8, 16), 0)
    assert.equal(Buffer.from(memory.buffer, 16, 13).toString(), 'check\0中文\0')
  }
  return 'ok'
}

// 官方正文记作静态属性。只核对两端共同支持的事件，不把其余原生事件记作已实现。
function performanceTypes(require) {
  const assert = require('node:assert/strict')
  const { PerformanceObserver, performance } = require('node:perf_hooks')
  const observer = new PerformanceObserver(() => {})
  const types = PerformanceObserver.supportedEntryTypes
  const common = ['function', 'mark', 'measure', 'resource']
  assert.equal(PerformanceObserver.supportedEntryTypes, types)
  assert.ok(Object.isFrozen(types))
  assert.equal('supportedEntryTypes' in observer, false)
  assert.deepEqual(types.filter(item => common.includes(item)), common)
  observer.observe({ entryTypes: common })
  try {
    performance.mark('instance-begin')
    performance.measure('instance-duration', 'instance-begin')
    const wrapped = performance.timerify(function testFunction() { return 42 })
    assert.equal(wrapped(), 42)
    performance.markResourceTiming({
      startTime: 1, endTime: 2, encodedBodySize: 5, decodedBodySize: 5,
    }, 'memory:fixture', 'fetch', globalThis, '', {}, 200)
    const items = observer.takeRecords()
    assert.deepEqual(items.map(item => item.entryType).sort(), common)
  } finally {
    observer.disconnect()
    performance.clearMarks('instance-begin')
    performance.clearMeasures('instance-duration')
    performance.clearResourceTimings('memory:fixture')
  }
  return 'ok'
}

// PerformanceNodeEntry 由观察器交付，不是公开构造器。函数计时保留实参身份，不提供 GC 专属字段。
async function performanceNode(require) {
  const assert = require('node:assert/strict')
  const hooks = require('node:perf_hooks')
  assert.equal(Object.hasOwn(hooks, 'PerformanceNodeEntry'), false)
  assert.equal(Object.hasOwn(await import('node:perf_hooks'), 'PerformanceNodeEntry'), false)
  const received = Promise.withResolvers()
  const observer = new hooks.PerformanceObserver(list => received.resolve(list.getEntriesByType('function')))
  try {
    observer.observe({ type: 'function' })
    const marker = {}
    const measured = hooks.timerify(function measuredCall(value, n) { return value === marker && n === 42 })
    assert.equal(measured(marker, 42), true)
    const entries = await received.promise
    assert.equal(entries.length, 1)
    const [entry] = entries
    assert.ok(entry instanceof hooks.PerformanceEntry)
    assert.equal(entry.constructor.name, 'PerformanceNodeEntry')
    assert.equal(entry.constructor.length, 0)
    assert.equal(Object.getPrototypeOf(entry.constructor), hooks.PerformanceEntry)
    assert.equal(Object.prototype.toString.call(entry), '[object Object]')
    assert.throws(() => new entry.constructor(), { name: 'TypeError', code: 'ERR_ILLEGAL_CONSTRUCTOR' })
    const prototype = Object.getPrototypeOf(entry)
    const getter = Object.getOwnPropertyDescriptor(prototype, 'detail').get
    assert.throws(() => getter.call({}), {
      name: 'TypeError', code: 'ERR_INVALID_THIS', message: 'Value of "this" must be of type NodePerformanceEntry',
    })
    assert.throws(() => prototype.toJSON.call(null), { code: 'ERR_INVALID_THIS' })
    assert.equal(entry.entryType, 'function')
    assert.equal(entry.name, 'measuredCall')
    assert.equal(entry[0], marker)
    assert.equal(entry.detail[0], marker)
    assert.equal(entry.detail[1], 42)
    assert.equal('flags' in entry, false)
    assert.equal('kind' in entry, false)
    const saved = entry.toJSON()
    assert.equal(saved.detail, entry.detail)
    assert.ok(saved.duration >= 0 && saved.startTime >= 0)
    for (const name of ['name', 'entryType', 'duration', 'startTime', 'detail']) {
      Object.defineProperty(entry, name, { value: 'shadowed' })
    }
    assert.deepEqual(entry.toJSON(), saved)
  } finally {
    observer.disconnect()
  }
  return 'ok'
}

export function instanceCases() {
  const codecs = ['Deflate', 'DeflateRaw', 'Inflate', 'InflateRaw', 'Gzip', 'Gunzip', 'Unzip',
    'BrotliCompress', 'BrotliDecompress', 'ZstdCompress', 'ZstdDecompress']
  const make = (run, module, evidence, linked = []) => {
    const id = 'behavior/source-instance-' + run.name.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())
    const sourceVerificationTypes = {}
    for (const [type, fields] of Object.entries(evidence)) {
      for (const name of fields) sourceVerificationTypes['node:' + module + '.' + name] = type
    }
    return {
      id, filename: id + '.cjs', category: 'behavior', modules: ['node:' + module],
      apis: [...Object.keys(sourceVerificationTypes), ...linked], sourceVerificationTypes,
      source: 'return await (' + run.toString() + ')(require' + (run === compression ? ', ' + JSON.stringify(codecs) : '') + ')',
    }
  }
  return [
    make(readable, 'stream', { callback: ['_construct', '_read', '_destroy'] }),
    make(writable, 'stream', { callback: ['_construct', '_write', '_writev', '_final', '_destroy'] }),
    make(transform, 'stream', { callback: ['_transform', '_flush'] }),
    make(halfOpen, 'stream', { value: ['Duplex', 'PassThrough', 'Transform'].map(type => type + '.prototype.allowHalfOpen') }),
    make(compression, 'zlib', {
      factory: ['ZlibBase'],
      call: ['params', 'flush', 'close', 'reset'].map(name => 'ZlibBase.prototype.' + name),
      value: ['ZlibBase.prototype.bytesWritten', ...codecs.map(name => name + '.prototype.allowHalfOpen')],
    }),
    make(script, 'vm', {
      value: ['cachedData', 'cachedDataProduced', 'cachedDataRejected', 'sourceMapURL'].map(name => 'Script.prototype.' + name),
    }),
    make(wasi, 'wasi', { value: ['WASI.prototype.wasiImport'] }),
    make(performanceTypes, 'perf_hooks', { getter: ['PerformanceObserver.supportedEntryTypes'] },
      ['node:perf_hooks.PerformanceObserver.prototype.supportedEntryTypes']),
    make(performanceNode, 'perf_hooks', {
      factory: ['PerformanceNodeEntry'], getter: ['PerformanceNodeEntry.prototype.detail'],
    }),
  ]
}
