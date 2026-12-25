const assert = require('node:assert/strict')
const { getEventListeners } = require('node:events')
const target = new EventTarget()
for (const Type of [Event, CustomEvent]) {
  assert.throws(() => new Type(), { code: 'ERR_MISSING_ARGS' })
  assert.throws(() => new Type('event', []), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(new Type(undefined).type, 'undefined')
}
assert.equal(new Event('event').detail, undefined)
assert.equal(new CustomEvent('event').detail, null)
assert.equal(new CustomEvent('event', { detail: false }).detail, false)
assert.equal(Object.prototype.toString.call(new CustomEvent('event')), '[object CustomEvent]')
assert.throws(() => target.addEventListener('event'), { code: 'ERR_MISSING_ARGS' })
assert.throws(() => target.dispatchEvent({ type: 'event' }), { code: 'ERR_INVALID_ARG_TYPE' })

// 即使没有可登记的监听器，注册选项仍按顺序读取一次。无效信号先于空监听器被拒绝。
const accesses = []
const options = {
  get once() { accesses.push('once'); return false },
  get capture() { accesses.push('capture'); return true },
  get passive() { accesses.push('passive'); return true },
  get signal() { accesses.push('signal'); return null },
}
assert.throws(() => target.addEventListener('event', null, options), { code: 'ERR_INVALID_ARG_TYPE' })
assert.deepEqual(accesses, ['once', 'capture', 'passive', 'signal'])
target.removeEventListener('event', null, options)
assert.equal(accesses.length, 4)

// 监听器必须收到同一个事件和 detail 对象。在被动监听器中不得取消默认动作。
const detail = { count: 1 }
const event = new CustomEvent('change', { cancelable: true, detail })
let observed
let recursion
target.addEventListener('change', function (value) {
  observed = [value === event, value.detail === detail, value.currentTarget === this, this === target]
  value.preventDefault()
  try {
    target.dispatchEvent(value)
  } catch (error) {
    recursion = error.code
  }
}, { passive: true, once: true })
assert.equal(target.dispatchEvent(event), true)
assert.deepEqual(observed, [true, true, true, true])
assert.equal(recursion, 'ERR_EVENT_RECURSION')
assert.equal(event.defaultPrevented, false)
assert.equal(event.target, target)
assert.equal(event.srcElement, target)
assert.equal(event.currentTarget, null)
event.preventDefault()
assert.equal(target.dispatchEvent(event), false)

// 监听器查重不影响信号的移除能力。取消时区分捕获与非捕获注册。
const controller = new AbortController()
const listener = () => {}
target.addEventListener('event', listener, true)
target.addEventListener('event', listener)
target.addEventListener('event', listener, { capture: true, signal: controller.signal })
assert.equal(getEventListeners(target, 'event').length, 2)
controller.abort()
assert.equal(getEventListeners(target, 'event').length, 1)
target.removeEventListener('event', listener)
assert.equal(getEventListeners(target, 'event').length, 0)
'ok'
