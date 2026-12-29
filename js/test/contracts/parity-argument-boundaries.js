const assert = require('node:assert/strict')
const timers = require('node:timers/promises')
const { getEventListeners } = require('node:events')
const { MIMEParams, MIMEType } = require('node:util')

// Promise 计时器先验证 signal 再验证 ref，参数错误返回拒绝的 Promise。
for (const start of [
  options => timers.setImmediate('ready', options),
  options => timers.setTimeout(1, 'ready', options),
]) {
  const pending = start({ signal: {}, ref: 'invalid' })
  assert.ok(pending instanceof Promise)
  await assert.rejects(pending, {
    code: 'ERR_INVALID_ARG_TYPE',
    message: 'The "options.signal" property must be an instance of AbortSignal. Received an instance of Object',
  })
  await assert.rejects(start({ ref: 1 }), {
    code: 'ERR_INVALID_ARG_TYPE',
    message: 'The "options.ref" property must be of type boolean. Received type number (1)',
  })
  const controller = new AbortController()
  const reads = []
  const result = await start({
    get signal() {
      reads.push('signal')
      return controller.signal
    },
    get ref() {
      reads.push('ref')
      return true
    },
  })
  assert.equal(result, 'ready')
  assert.deepEqual(reads, ['signal', 'signal', 'ref', 'ref', 'signal', 'ref'])
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
  const reason = new Error('cancelled')
  const waiting = start({ signal: controller.signal })
  controller.abort(reason)
  await assert.rejects(waiting, error => {
    assert.equal(error.name, 'AbortError')
    assert.equal(error.code, 'ABORT_ERR')
    assert.equal(error.cause, reason)
    assert.equal(Object.getOwnPropertyDescriptor(error, 'cause').enumerable, false)
    return true
  })
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
}
const delayError = {
  code: 'ERR_INVALID_ARG_TYPE',
  message: 'The "delay" argument must be of type number. Received type string (\'1\')',
}
await assert.rejects(timers.setTimeout('1', null, null), delayError)
assert.equal(timers.scheduler, require('node:timers').promises.scheduler)
await assert.rejects(timers.scheduler.wait('1'), delayError)
await assert.rejects(timers.setInterval('1').next(), delayError)

// 独立创建的参数表忽略额外参数。只转换 ASCII 大写字母，失败不改动已有值。
for (const params of [new MIMEParams({}), new MIMEType('text/plain').params]) {
  params.set('TITLE', 'a b')
  assert.equal(params.get('Title'), 'a b')
  assert.equal(params.toString(), 'title="a b"')
  assert.throws(() => params.set('FÉE', 'bad'), error => {
    assert.equal(error.code, 'ERR_INVALID_MIME_SYNTAX')
    assert.equal(String(error), 'TypeError [ERR_INVALID_MIME_SYNTAX]: The MIME syntax for a parameter name in "fÉe" is invalid at 1')
    return true
  })
  assert.throws(() => params.set('title', 'x\ry'), { code: 'ERR_INVALID_MIME_SYNTAX' })
  for (const method of ['get', 'has', 'delete', 'set']) assert.throws(() => params[method](Symbol('key')), TypeError)
  assert.deepEqual([...params], [['title', 'a b']])
}

// 只用无效前值核对 getter 调用顺序。无论是否具备资源权限，均应先拒绝参数。
for (const name of ['cpuUsage', 'threadCpuUsage']) {
  for (const key of ['user', 'system']) {
    let reads = 0
    const previous = { user: 0, system: 0 }
    Object.defineProperty(previous, key, {
      get() {
        return ++reads === 1 ? -1 : 'bad'
      },
    })
    assert.throws(() => process[name](previous), {
      code: 'ERR_INVALID_ARG_TYPE',
      message: 'The "prevValue.' + key + '" property must be of type number. Received type string (\'bad\')',
    })
    assert.equal(reads, 2)
    let count = 0
    const out = { user: 0, system: 0 }
    Object.defineProperty(out, key, {
      get() {
        return -(++count)
      },
    })
    assert.throws(() => process[name](out), error => {
      assert.equal(String(error), "RangeError [ERR_INVALID_ARG_VALUE]: The property 'prevValue." + key + "' is invalid. Received -3")
      return true
    })
    assert.equal(count, 3)
  }
}
'ok'
