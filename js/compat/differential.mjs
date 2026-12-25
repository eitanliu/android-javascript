import { readFile } from 'node:fs/promises'

// 共享契约含断言。额外的差分样本直接传回实际值，避免只比较脚本有没有抛异常。
const contracts = {
  'parity-buffer-official': ['buffer.Buffer.from', 'buffer.Buffer.prototype.indexOf', 'string_decoder.StringDecoder.prototype.write'],
  'parity-core-official': ['assert.deepStrictEqual', 'events.EventEmitter.prototype.on', 'util.isDeepStrictEqual'],
  'parity-path-official': ['path.join', 'querystring.escape', 'url.pathToFileURL', 'url.fileURLToPath'],
  'parity-stream-official': ['stream.Readable', 'stream.Writable'],
  'parity-readline-official': ['readline.createInterface', 'readline/promises.createInterface', 'readline/promises.Readline'],
  'parity-timers-official': ['timers.clearTimeout', 'timers.clearImmediate', 'timers/promises.scheduler'],
  'parity-dom-event-options': ['global.Event', 'global.EventTarget', 'global.CustomEvent'],
  'parity-async-resource': ['async_hooks.AsyncResource', 'async_hooks.AsyncLocalStorage', 'events.EventEmitterAsyncResource'],
  'parity-async-continuation': ['async_hooks.AsyncLocalStorage.prototype.run', 'async_hooks.AsyncLocalStorage.prototype.getStore'],
  'parity-diagnostics-channel': ['diagnostics_channel.channel', 'diagnostics_channel.subscribe', 'diagnostics_channel.tracingChannel'],
  'parity-histogram-diff': ['perf_hooks.createHistogram', 'perf_hooks.importHistogram'],
  'parity-performance-official': ['perf_hooks.timerify', 'perf_hooks.PerformanceObserver', 'perf_hooks.performance.markResourceTiming'],
  'parity-runtime-modules': ['module.isBuiltin', 'module.builtinModules', 'module.SourceMap', 'module.getSourceMapsSupport',
    'module.setSourceMapsSupport', 'sea.isSea', 'tty.isatty', 'punycode.toASCII'],
}

function example(category, name, paths, source) {
  const id = category + '/' + name
  const apis = paths.map(path => path.startsWith('global.') ? path : 'node:' + path)
  return {
    id, category, filename: id + '.js', apis, source,
    modules: [...new Set(apis.map(path => path.split('.')[0]))],
  }
}

export async function differentialCases() {
  const cases = []
  for (const [name, paths] of Object.entries(contracts)) {
    const source = await readFile(new URL('../test/contracts/' + name + '.js', import.meta.url), 'utf8')
    cases.push(example('behavior', name, paths, source + "\nreturn 'ok'"))
  }
  cases.push(example('differential', 'events-order', ['events.EventEmitter.prototype.once', 'events.EventEmitter.prototype.emit'], `
    const { EventEmitter } = require('node:events')
    const bus = new EventEmitter()
    const key = Symbol('event')
    const trace = []
    bus.on(key, function(value) { trace.push([this === bus, value, bus.listenerCount(key)]) })
    bus.prependOnceListener(key, value => trace.push(value))
    const emitted = bus.emit(key, 'one')
    await Promise.resolve().then(() => bus.emit(key, 'two'))
    bus.removeAllListeners()
    return JSON.stringify([trace, emitted, bus.emit(key), bus.eventNames().length])
  `))
  cases.push(example('differential', 'return-types-and-errors', ['buffer.Buffer.from', 'buffer.Buffer.prototype.readUInt32LE',
    'path.parse', 'querystring.parse', 'timers/promises.setTimeout'], `
    const values = []
    const typed = require('node:querystring').parse('a=1&a=2&b=%E4%B8%AD')
    values.push([Object.getPrototypeOf(typed) === null, typed])
    const bytes = Buffer.from([0,128,255])
    values.push([Buffer.isBuffer(bytes), Array.from(bytes), bytes.toString('base64')])
    for (const run of [() => bytes.readUInt32LE(0), () => require('node:path').parse(null)]) {
      try { values.push(run()) } catch (error) { values.push([error.name, error.code]) }
    }
    const signal = AbortSignal.abort('cancel')
    try { await require('node:timers/promises').setTimeout(10, null, { signal }) }
    catch (error) { values.push([error.name, error.code, error.cause]) }
    return JSON.stringify(values)
  `))
  cases.push(example('differential', 'seeded-binary', ['buffer.Buffer.prototype.writeUInt32LE',
    'buffer.Buffer.prototype.readUInt32LE', 'buffer.Buffer.prototype.subarray', 'buffer.Buffer.prototype.indexOf'], `
    let state = 0x72656772
    const random = () => state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const data = Buffer.alloc(32)
    const checks = []
    for (let round = 0; round < 256; round++) {
      const offset = random() % 29
      data.writeUInt32LE(random(), offset)
      const needle = data.subarray(offset, offset + 2)
      checks.push([data.readUInt32LE(offset), data.indexOf(needle, random() % 50 - 25), needle.toString('hex')])
    }
    return JSON.stringify(checks)
  `))
  return cases
}
