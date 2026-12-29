const assert = require('node:assert/strict')
const events = require('node:events')
const pending = new events.EventEmitter()
const failed = events.once(pending, 'secureConnect')
const denied = Object.assign(new Error('denied'), { code: 'EACCES' })
pending.emit('error', denied)
assert.equal(pending.listenerCount('secureConnect'), 0)
assert.equal(pending.listenerCount('error'), 0)
await assert.rejects(failed, error => error === denied)
const event = new EventTarget()
const { kMaxEventTargetListeners: limit, kMaxEventTargetListenersWarned: warned } = events
const initial = events.defaultMaxListeners
try {
  events.defaultMaxListeners = 16
  assert.equal(event[limit], initial)
  assert.equal(new EventTarget()[limit], 16)
  assert.equal(new AbortController().signal[limit], 0)
} finally {
  events.defaultMaxListeners = initial
}
assert.equal(events.getMaxListeners({ [limit]: 43 }), 43)
const { port1, port2 } = new MessageChannel()
const signal = new AbortController().signal
const warnings = []
const observe = warning => {
  if (warning.name === 'MaxListenersExceededWarning') warnings.push(warning)
}
process.on('warning', observe)
try {
  for (const [target, label] of [[event, 'EventTarget'], [signal, '[AbortSignal]'], [port1, '[MessagePort]']]) {
    assert.deepEqual(Object.getOwnPropertyDescriptor(target, warned), {
      value: false, enumerable: true, writable: true, configurable: true,
    })
    events.setMaxListeners(1, target)
    assert.equal(target[limit], 1)
    assert.equal(events.getMaxListeners(target), target === port1 ? initial : 1)
    if (target === port1) assert.equal(port1.getMaxListeners(), 1)
    const listener = () => {}
    target.addEventListener('entry', listener)
    target.addEventListener('entry', listener)
    assert.equal(target[warned], false)
    target.addEventListener('entry', listener, { capture: true })
    assert.equal(target[warned], true)
    target.addEventListener('other', () => {})
    target.addEventListener('other', () => {})
    assert.equal(warnings.length, 0)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(warnings.length, 1)
    const warning = warnings.pop()
    assert.equal(warning.target, target)
    assert.equal(warning.type, 'entry')
    assert.equal(warning.count, 2)
    assert.equal(warning.message, 'Possible EventTarget memory leak detected. 2 entry listeners added to ' + label +
      '. MaxListeners is 1. Use events.setMaxListeners() to increase limit')
    events.setMaxListeners(1, target)
    assert.equal(target[warned], false)
    target.addEventListener('other', () => {})
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(warnings.length, 1)
    assert.equal(warnings.pop().count, 3)
    events.setMaxListeners(0, target)
    target.addEventListener('other', () => {})
    assert.equal(target[warned], false)
  }
  events.setMaxListeners(1, signal)
  signal.onabort = () => {}
  signal.addEventListener('abort', () => {})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].type, 'abort')
} finally {
  process.off('warning', observe)
  port1.close()
  port2.close()
}
const waiting = events.once(event, 'done')
event.dispatchEvent(new Event('done'))
assert.equal((await waiting)[0].type, 'done')
assert.throws(() => { events.captureRejections = 42 }, { code: 'ERR_INVALID_ARG_TYPE' })
const previousCapture = events.captureRejections
events.captureRejections = true
const inherited = new events.EventEmitter()
events.captureRejections = previousCapture
const delivered = new Promise(resolve => inherited.once('error', error => resolve(error.message)))
inherited.on('run', async () => { throw Error('captured') })
inherited.emit('run')
assert.equal(await delivered, 'captured')
assert.equal(assert.AssertionError.prepareStackTrace, Error.prepareStackTrace)
const source = new events.EventEmitter({ captureRejections: true })
events.setMaxListeners(4, source)
assert.equal(events.getMaxListeners(source), 4)
const errors = []
source.on(events.errorMonitor, e => errors.push('monitor:' + e.message))
const notified = new Promise(resolve => source.on('error', e => {
  errors.push('error:' + e.message)
  resolve()
}))
const fail = async () => { throw Error('no') }
source.once('request', fail)
assert.equal(events.getEventListeners(source, 'request')[0], fail)
source.emit('request')
await notified
assert.deepStrictEqual(errors, ['monitor:no', 'error:no'])
const control = new AbortController()
let fired = false
const token = events.addAbortListener(control.signal, () => { fired = true })
token[Symbol.dispose]()
control.abort()
assert.equal(fired, false)
const channel = require('node:diagnostics_channel').tracingChannel('example')
const phases = []
const listeners = Object.fromEntries(['start', 'end', 'asyncStart', 'asyncEnd', 'error'].map(name =>
  [name, () => phases.push(name)]))
channel.subscribe(listeners)
assert.equal(channel.hasSubscribers, true)
assert.equal(channel.traceSync(n => n * 2, {}, null, 21), 42)
assert.equal(await channel.tracePromise(async () => 5), 5)
assert.deepStrictEqual(phases, ['start', 'end', 'start', 'end', 'asyncStart', 'asyncEnd'])
channel.unsubscribe(listeners)
assert.equal(channel.hasSubscribers, false)
const trace = require('node:trace_events').createTracing({ categories: ['node.test'] })
trace.enable()
try {
  assert.ok(require('trace_events').getEnabledCategories().includes('node.test'))
} finally {
  trace.disable()
}
'ok'
