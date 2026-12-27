const inspect = '[Symbol.for("nodejs.util.inspect.custom")]'
const tag = '[Symbol.toStringTag]'
const codes = [
  'INDEX_SIZE', 'DOMSTRING_SIZE', 'HIERARCHY_REQUEST', 'WRONG_DOCUMENT', 'INVALID_CHARACTER',
  'NO_DATA_ALLOWED', 'NO_MODIFICATION_ALLOWED', 'NOT_FOUND', 'NOT_SUPPORTED', 'INUSE_ATTRIBUTE',
  'INVALID_STATE', 'SYNTAX', 'INVALID_MODIFICATION', 'NAMESPACE', 'INVALID_ACCESS', 'VALIDATION',
  'TYPE_MISMATCH', 'SECURITY', 'NETWORK', 'ABORT', 'URL_MISMATCH', 'QUOTA_EXCEEDED', 'TIMEOUT',
  'INVALID_NODE_TYPE', 'DATA_CLONE',
].map(name => name + '_ERR')

function exceptions(assert, names) {
  const legacy = ['IndexSize', 'DOMStringSize', 'HierarchyRequest', 'WrongDocument', 'InvalidCharacter',
    'NoDataAllowed', 'NoModificationAllowed', 'NotFound', 'NotSupported', 'InUseAttribute', 'InvalidState',
    'Syntax', 'InvalidModification', 'Namespace', 'InvalidAccess', 'Validation', 'TypeMismatch', 'Security',
    'Network', 'Abort', 'URLMismatch', 'QuotaExceeded', 'Timeout', 'InvalidNodeType', 'DataClone']
  for (const [index, key] of names.entries()) {
    const name = legacy[index] + 'Error'
    const ex = new DOMException('sample', name)
    const number = index + 1
    assert.equal(DOMException[key], number)
    assert.equal(ex[key], number)
    assert.equal(ex.name, name)
    assert.equal(ex.message, 'sample')
    // 废弃常量仍可读取，但这些旧名称已不再匹配实例错误码。
    assert.equal(ex.code, [2, 6, 16].includes(number) ? 0 : number)
    assert.equal(ex[Symbol.toStringTag], 'DOMException')
  }
  assert.equal(new DOMException('x', 'NotListed').code, 0)
  return names.length
}

function events(assert, name) {
  const Type = globalThis[name]
  const custom = Symbol.for('nodejs.util.inspect.custom')
  const detail = { id: 17 }
  const target = new EventTarget()
  assert.deepEqual([Type.NONE, Type.CAPTURING_PHASE, Type.AT_TARGET, Type.BUBBLING_PHASE], [0, 1, 2, 3])
  assert.equal(target[Symbol.toStringTag], 'EventTarget')
  assert.equal(target[custom](1, {}), 'EventTarget {}')
  const event = new Type('sample', { cancelable: true, composed: true, bubbles: true, detail })
  assert.equal(event[Symbol.toStringTag], name)
  assert.equal(event[custom](-1, {}), name)
  assert.ok(event[custom](1, {}).includes("type: 'sample'"))
  assert.equal(event.isTrusted, false)
  assert.ok(Number.isFinite(event.timeStamp))
  assert.equal(event.type, 'sample')
  assert.ok(event.bubbles && event.composed && event.cancelable)
  assert.equal(event.returnValue, true)
  assert.deepEqual(event.composedPath(), [])
  const trace = []
  function cancel(e) {
    trace.push([this, e, e.target, e.currentTarget, e.srcElement, e.composedPath(), e.eventPhase])
    e.preventDefault()
    e.stopPropagation()
    e.initEvent('ignored')
  }
  let second = 0
  const later = () => { second++ }
  target.addEventListener(event.type, cancel)
  target.addEventListener(event.type, cancel, { once: true })
  target.addEventListener(event.type, later)
  assert.equal(target.dispatchEvent(event), false)
  assert.equal(target.dispatchEvent(event), false)
  assert.equal(trace.length, 2)
  assert.equal(second, 2)
  for (const entry of trace) {
    assert.equal(entry[1], event)
    for (const item of [entry[0], entry[2], entry[3], entry[4], entry[5][0]]) assert.equal(item, target)
    assert.equal(entry[5].length, 1)
    assert.equal(entry[6], Type.AT_TARGET)
  }
  assert.equal(event.currentTarget, null)
  assert.equal(event.eventPhase, Type.NONE)
  assert.equal(event.type, 'sample')
  assert.equal(event.defaultPrevented, true)
  assert.equal(event.returnValue, false)
  assert.equal(event.cancelBubble, true)
  target.removeEventListener('sample', cancel)
  target.addEventListener('blocked', e => e.stopImmediatePropagation(), { once: true })
  target.addEventListener('blocked', later)
  event.initEvent('blocked', false, true)
  assert.equal(event.type, 'blocked')
  assert.equal(event.bubbles, false)
  assert.equal(event.defaultPrevented, true)
  event.initEvent('blocked', false, false)
  assert.equal(event.defaultPrevented, false)
  event.initEvent('blocked', false, true)
  assert.equal(event.defaultPrevented, true)
  if (name === 'CustomEvent') assert.equal(event.detail, detail)
  assert.equal(target.dispatchEvent(event), false)
  assert.equal(second, 2)
  assert.equal(target.dispatchEvent(new Type('blocked')), true)
  assert.equal(second, 3)
  assert.equal(target.dispatchEvent(new Type('sample')), true)
  assert.equal(trace.length, 2)
  const other = new Type('setter', { cancelable: true })
  other.cancelBubble = true
  other.cancelBubble = false
  other.returnValue = false
  assert.equal(other.cancelBubble, true)
  assert.equal(other.defaultPrevented, true)
  return name
}

async function abort(assert) {
  const inspect = Symbol.for('nodejs.util.inspect.custom')
  const controller = new AbortController()
  const signal = controller.signal
  const synthetic = new Event('abort', { isTrusted: true })
  const local = []
  const collect = e => local.push(e.isTrusted)
  signal.addEventListener('abort', collect)
  signal.dispatchEvent(synthetic)
  signal.dispatchEvent(synthetic)
  signal.removeEventListener('abort', collect)
  assert.deepEqual(local, [false, false])
  assert.equal(synthetic.isTrusted, false)
  assert.equal(signal.aborted, false)
  assert.equal(signal, controller.signal)
  assert.equal(controller[Symbol.toStringTag], 'AbortController')
  assert.equal(signal[Symbol.toStringTag], 'AbortSignal')
  assert.equal(controller[inspect](1, {}), 'AbortController { signal: AbortSignal { aborted: false } }')
  assert.equal(signal[inspect](1, {}), 'AbortSignal { aborted: false }')
  assert.equal(signal.aborted, false)
  assert.equal(signal.reason, undefined)
  assert.equal(signal.throwIfAborted(), undefined)
  const order = []
  const added = e => order.push([e.type, e.target === signal, e.isTrusted])
  signal.addEventListener('user', added)
  assert.equal(signal.dispatchEvent(new Event('user')), true)
  signal.removeEventListener('user', added)
  signal.dispatchEvent(new Event('user'))
  const combined = AbortSignal.any([signal, signal])
  signal.addEventListener('abort', added)
  signal.addEventListener('abort', added)
  let original
  const handler = event => {
    original = event
    order.push(['handler', signal.aborted, combined.aborted])
  }
  signal.onabort = handler
  assert.equal(signal.onabort, handler)
  combined.onabort = () => order.push(['combined', combined.reason === signal.reason])
  const reason = new Error('stop')
  controller.abort(reason)
  controller.abort(new Error('late'))
  assert.deepEqual(order, [['user', true, false], ['abort', true, true], ['handler', true, true], ['combined', true]])
  assert.equal(signal.reason, reason)
  const relay = new EventTarget()
  relay.addEventListener('abort', collect)
  relay.dispatchEvent(original)
  relay.dispatchEvent(synthetic)
  assert.deepEqual(local, [false, false, true, false])
  assert.throws(() => combined.throwIfAborted(), error => error === reason)
  signal.onabort = null
  assert.equal(signal.onabort, null)
  assert.equal(AbortSignal.abort('ready').reason, 'ready')
  const timed = AbortSignal.timeout(1)
  // 原生超时信号不保活，独立定时器只在未交付时使样本明确失败。
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(Error('timeout signal not delivered')), 3000)
    timed.addEventListener('abort', event => {
      clearTimeout(deadline)
      if (event.isTrusted) resolve()
      else reject(Error('unexpected timeout event origin'))
    }, { once: true })
  })
  assert.ok(timed.reason instanceof DOMException)
  assert.equal(timed.reason.name, 'TimeoutError')
  return order
}

function members(root, kind, keys) {
  return Object.fromEntries(keys.map(key => ['global.' + root + (key.startsWith('[') ? '' : '.') + key, kind]))
}

function sample(id, run, input, globalVerificationTypes) {
  id = 'behavior/global-events-' + id
  return {
    id, filename: id + '.cjs', category: 'behavior', modules: ['global'],
    apis: Object.keys(globalVerificationTypes), globalVerificationTypes,
    source: 'return await (' + run.toString() + ')(require("node:assert/strict"), ' + JSON.stringify(input) + ')',
  }
}

export function globalEventCases() {
  const cases = [sample('exceptions', exceptions, codes, {
    ...members('DOMException', 'value', codes),
    ...members('DOMException.prototype', 'value', [...codes, tag]),
    ...members('DOMException.prototype', 'getter', ['code', 'message', 'name']),
  })]
  for (const name of ['Event', 'CustomEvent']) {
    const prototype = name + '.prototype'
    cases.push(sample(name.toLowerCase(), events, name, {
      ...members(name, 'value', ['NONE', 'CAPTURING_PHASE', 'AT_TARGET', 'BUBBLING_PHASE']),
      ...members(prototype, 'value', [tag]),
      ...members(prototype, 'getter', ['type', 'target', 'currentTarget', 'eventPhase', 'bubbles', 'cancelable',
        'composed', 'defaultPrevented', 'isTrusted', 'timeStamp', 'srcElement', ...(name === 'CustomEvent' ? ['detail'] : [])]),
      ...members(prototype, 'setter', ['cancelBubble', 'returnValue']),
      ...members(prototype, 'call', ['initEvent', 'preventDefault', 'stopPropagation', 'stopImmediatePropagation', 'composedPath', inspect]),
      ...members('EventTarget.prototype', 'event', ['addEventListener', 'dispatchEvent', 'removeEventListener']),
      ...members('EventTarget.prototype', 'call', [inspect]),
      ...members('EventTarget.prototype', 'value', [tag]),
    }))
  }
  cases.push(sample('abort', abort, null, {
    ...members('AbortController.prototype', 'call', ['abort', inspect]),
    ...members('AbortController.prototype', 'getter', ['signal']),
    ...members('AbortController.prototype', 'value', [tag]),
    ...members('AbortSignal', 'call', ['abort', 'any', 'timeout']),
    ...members('AbortSignal.prototype', 'getter', ['aborted', 'reason']),
    ...members('AbortSignal.prototype', 'call', ['throwIfAborted', inspect]),
    ...members('AbortSignal.prototype', 'event', ['onabort', 'addEventListener', 'removeEventListener', 'dispatchEvent']),
    ...members('AbortSignal.prototype', 'value', [tag]),
  }))
  return cases
}
