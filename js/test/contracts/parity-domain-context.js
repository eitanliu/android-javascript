const assert = require('node:assert/strict')
const domain = require('node:domain')
const { EventEmitter } = require('node:events')
const before = Object.getOwnPropertyDescriptor(domain, 'active')
assert.ok(before.enumerable && before.writable && before.configurable)
assert.equal(before.value, null)
assert.equal(EventEmitter.prototype.emit.length, 0)
const outer = domain.create()
const inner = domain.create()
const target = new EventEmitter()
assert.equal(Object.hasOwn(outer, 'members'), true)
assert.equal(domain.Domain.prototype.members, undefined)
outer.add(target)
assert.equal(Object.getOwnPropertyDescriptor(target, 'domain').enumerable, false)
inner.add(target)
assert.deepEqual(outer.members, [])
assert.equal(inner.members[0], target)
inner.remove(target)
assert.equal(target.domain, null)
outer.enter()
inner.enter()
assert.equal(domain.active, inner)
outer.exit()
assert.equal(domain.active, undefined)
assert.equal(process.domain, undefined)
const trace = []
const monitor = error => trace.push([error.message, domain.active === outer, process.hasUncaughtExceptionCaptureCallback()])
process.on('uncaughtExceptionMonitor', monitor)
try {
  for (const kind of ['bind', 'tick', 'timer']) {
    const result = new Promise(resolve => outer.once('error', resolve))
    const fail = () => { throw new Error(kind) }
    if (kind === 'bind') setImmediate(outer.bind(fail))
    else outer.run(() => {
      if (kind === 'tick') process.nextTick(fail)
      else setTimeout(fail, 1)
    })
    const error = await result
    assert.equal(error.domain, outer)
    assert.equal(error.domainThrown, true)
    assert.equal(Object.getOwnPropertyDescriptor(error, 'domain').enumerable, false)
    assert.notEqual(process.domain, outer)
  }
} finally {
  process.off('uncaughtExceptionMonitor', monitor)
}
assert.deepEqual(trace, [['bind', true, true], ['tick', true, true], ['timer', true, true]])
assert.equal(outer.intercept(value => value + 1)(null, 41), 42)
'ok'
