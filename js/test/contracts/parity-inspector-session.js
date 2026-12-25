const assert = require('node:assert/strict')
const inspector = require('node:inspector')
const promises = require('node:inspector/promises')
const { EventEmitter } = require('node:events')

// 仅使用当前脚本的本地会话，不打开监听端口、不切换线程。
assert.equal(inspector.Session, (await import('node:inspector')).Session)
assert.equal(promises.Session, (await import('node:inspector/promises')).Session)
assert.equal(inspector.console, promises.console)
assert.equal(Object.getPrototypeOf(promises.Session.prototype), inspector.Session.prototype)
const session = new inspector.Session()
assert.ok(session instanceof EventEmitter)
assert.equal(session.post.length, 3)
assert.throws(() => session.post('Runtime.enable'), { code: 'ERR_INSPECTOR_NOT_CONNECTED' })
assert.throws(() => session.post(2), { code: 'ERR_INVALID_ARG_TYPE' })
assert.equal(session.connect(), undefined)
try {
  assert.throws(() => session.connect(), { code: 'ERR_INSPECTOR_ALREADY_CONNECTED' })
  assert.throws(() => session.post('Runtime.enable', 1), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => session.post('Runtime.enable', {}, 'callback'), { code: 'ERR_INVALID_ARG_TYPE' })
  const order = []
  let context
  session.on('Runtime.executionContextCreated', message => {
    context = message
    order.push('specific')
  })
  session.on('inspectorNotification', message => {
    if (message === context) order.push('generic')
  })
  const returned = session.post('Runtime.enable', (error, result) => order.push(error, result))
  order.push('returned')
  assert.equal(returned, undefined)
  assert.deepEqual(order.slice(-5), ['specific', 'generic', null, {}, 'returned'])
  assert.equal(typeof context.params.context.id, 'number')
  const responses = []
  session.post('Runtime.evaluate', { expression: '3 + 4' }, (error, value) => responses.push(error, value))
  assert.deepEqual(responses, [null, { result: { type: 'number', value: 7, description: '7' } }])
  let posted = false
  const completed = new Promise(resolve => {
    session.post('Runtime.evaluate', { expression: 'Promise.resolve(6)', awaitPromise: true }, (error, value) => {
      resolve([posted, error, value.result.value])
    })
    posted = true
  })
  assert.deepEqual(await completed, [true, null, 6])
  const notifications = []
  session.on('Runtime.consoleAPICalled', message => {
    if (message.params.args[0]?.value === 'local-inspector') notifications.push(message.params)
  })
  inspector.console.log('local-inspector', 11)
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].type, 'log')
  assert.equal(notifications[0].args[1].value, 11)
  assert.equal(typeof notifications[0].timestamp, 'number')
  session.post('Runtime.disable')
  inspector.console.log('local-inspector', 22)
  assert.equal(notifications.length, 1)
} finally {
  session.disconnect()
}
assert.equal(session.disconnect(), undefined)

// 描述符读取不能调用 getter。以 objectId 传参保留对象身份，按值返回的数据只是一份副本。
const client = new promises.Session()
await assert.rejects(client.post('Runtime.enable'), { code: 'ERR_INSPECTOR_NOT_CONNECTED' })
client.connect()
try {
  const post = (method, params) => client.post('Runtime.' + method, params)
  await assert.rejects(post('evaluate', {}), { code: 'ERR_INSPECTOR_COMMAND', message: /-32602/ })
  await assert.rejects(post('unknownCommand'), { code: 'ERR_INSPECTOR_COMMAND', message: /-32601/ })
  await assert.rejects(post('getProperties', { objectId: 'invalid' }), { code: 'ERR_INSPECTOR_COMMAND' })
  const script = { expression: '7 * 6', sourceURL: 'local-expression.js', persistScript: true }
  await assert.rejects(post('compileScript', script), { code: 'ERR_INSPECTOR_COMMAND' })
  await post('enable')
  const { scriptId } = await post('compileScript', script)
  assert.equal(typeof scriptId, 'string')
  assert.equal((await post('runScript', { scriptId })).result.value, 42)
  await assert.rejects(post('runScript', { scriptId }), { code: 'ERR_INSPECTOR_COMMAND' })
  assert.deepEqual(await post('compileScript', { ...script, persistScript: false }), {})
  assert.ok((await post('compileScript', { ...script, expression: '2 +' })).exceptionDetails)
  const { result: object } = await post('evaluate', {
    expression: '({ count: 6, child: [4], get computed() { throw new Error("read") } })',
    objectGroup: 'values', generatePreview: true,
  })
  assert.equal(object.className, 'Object')
  assert.equal(typeof object.objectId, 'string')
  assert.equal(object.preview.properties.find(item => item.name === 'computed').type, 'accessor')
  const { objectId } = object
  const properties = await post('getProperties', { objectId, ownProperties: true })
  const fields = new Map(properties.result.map(field => [field.name, field]))
  assert.equal(fields.get('count').value.value, 6)
  assert.equal(fields.get('count').isOwn, true)
  assert.equal(fields.get('computed').get.type, 'function')
  assert.equal(fields.get('child').value.subtype, 'array')
  const child = fields.get('child').value.objectId
  const call = await post('callFunctionOn', {
    objectId, returnByValue: true,
    functionDeclaration: 'function (items, delta) { this.count += delta; return [this.child === items, this.count] }',
    arguments: [{ objectId: child }, { value: 5 }],
  })
  assert.deepEqual(call.result, { type: 'object', value: [true, 11] })
  const again = await post('getProperties', { objectId, ownProperties: true })
  assert.equal(again.result.find(field => field.name === 'count').value.value, 11)
  const number = await post('evaluate', { expression: '-0' })
  assert.equal(number.result.unserializableValue, '-0')
  const raised = await post('evaluate', { expression: 'throw new TypeError("local-failure")' })
  assert.equal(raised.exceptionDetails.text, 'Uncaught')
  assert.equal(raised.result.subtype, 'error')
  assert.match(raised.result.description, /TypeError: local-failure/)
  const promise = await post('evaluate', { expression: 'Promise.resolve({ value: 8 })' })
  const promiseObjectId = promise.result.objectId
  assert.equal(promise.result.subtype, 'promise')
  const settled = await post('awaitPromise', { promiseObjectId, returnByValue: true })
  assert.deepEqual(settled.result, { type: 'object', value: { value: 8 } })
  await post('releaseObject', { objectId: promiseObjectId })
  await assert.rejects(post('getProperties', { objectId: promiseObjectId }), { code: 'ERR_INSPECTOR_COMMAND' })
  await post('releaseObjectGroup', { objectGroup: 'values' })
  for (const id of [objectId, child]) {
    await assert.rejects(post('getProperties', { objectId: id }), { code: 'ERR_INSPECTOR_COMMAND' })
  }
  const pending = post('evaluate', { expression: 'new Promise(() => {})', awaitPromise: true })
  client.disconnect()
  await assert.rejects(pending, { code: 'ERR_INSPECTOR_COMMAND', message: /context was destroyed/ })
  client.connect()
  assert.equal((await post('evaluate', { expression: 'true' })).result.value, true)
} finally {
  client.disconnect()
}

// 未启用实验选项时，网络域接受启用命令，但不会转发手动事件，DOMStorage 不提供协议域。
const events = new promises.Session()
assert.equal(inspector.Network, promises.Network)
assert.equal(inspector.DOMStorage, promises.DOMStorage)
assert.equal(inspector.NetworkResources, promises.NetworkResources)
assert.throws(() => inspector.Network.responseReceived(null), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => inspector.DOMStorage.domStorageItemUpdated('invalid'), { code: 'ERR_INVALID_ARG_TYPE' })
await assert.rejects(events.post('Network.enable'), { code: 'ERR_INSPECTOR_NOT_CONNECTED' })
events.connect()
try {
  const ids = []
  events.on('Network.requestWillBeSent', message => ids.push(message.params.requestId))
  assert.deepEqual(await events.post('Network.enable'), {})
  const request = {
    requestId: 'local-record', timestamp: 1, wallTime: 1,
    request: { url: 'data:text/plain,local', method: 'GET', headers: {} },
  }
  inspector.Network.requestWillBeSent(request)
  const enabled = process.execArgv.includes('--experimental-network-inspection')
  assert.deepEqual(ids, enabled ? [request.requestId] : [])
  await events.post('Network.disable')
  inspector.Network.requestWillBeSent(request)
  assert.equal(ids.length, enabled ? 1 : 0)
  if (!process.execArgv.includes('--experimental-storage-inspection')) {
    await assert.rejects(events.post('DOMStorage.enable'), { code: 'ERR_INSPECTOR_COMMAND', message: /-32601/ })
  }
} finally {
  events.disconnect()
}
'ok'
