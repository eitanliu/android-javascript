// 只在传入的真实实例上观察 dispatchEvent 的转发。两次调用分别沿原型和实例取得的方法派发。
export function verifyHybridDispatch(assert, target, Type) {
  const key = Symbol.for('nodejs.internal.kHybridDispatch')
  assert.ok(target instanceof Type)
  assert.equal(Object.hasOwn(target, key), false)
  const dispatch = [Type.prototype[key], target[key]]
  assert.equal(dispatch[0], dispatch[1])
  const calls = []
  const received = []
  function onEvent(event) {
    received.push([event, this, event.currentTarget, event.eventPhase])
    event.preventDefault()
  }
  const first = new Event('review-hybrid', { cancelable: true })
  const second = new Event('review-hybrid', { cancelable: true })
  try {
    target[key] = function (...args) {
      const result = dispatch[calls.length].apply(this, args)
      calls.push({ receiver: this, args, result })
      return result
    }
    target.addEventListener(first.type, onEvent, { once: true })
    assert.equal(target.dispatchEvent(first), false)
    assert.equal(target.dispatchEvent(second), true)
    assert.equal(calls.length, 2)
    for (const [index, event] of [first, second].entries()) {
      const { receiver, args, result } = calls[index]
      assert.equal(receiver, target)
      assert.equal(args.length, 3)
      assert.equal(args[0], event)
      assert.equal(args[1], event.type)
      assert.equal(args[2], event)
      assert.equal(result, index === 0 ? undefined : true)
      assert.equal(event.defaultPrevented, index === 0)
      assert.equal(event.currentTarget, null)
      assert.equal(event.target, target)
    }
    assert.equal(received.length, 1)
    assert.equal(received[0][0], first)
    assert.equal(received[0][1], target)
    assert.equal(received[0][2], target)
    assert.equal(received[0][3], Event.AT_TARGET)
  } finally {
    delete target[key]
    target.removeEventListener(first.type, onEvent)
  }
  assert.equal(target[key], dispatch[1])
}
