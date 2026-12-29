const assert = require('node:assert/strict')
const events = require('node:events')
const inspector = require('node:inspector')
const promises = require('node:inspector/promises')

// 同一组监听器校验覆盖回调和 Promise 入口，不打开调试端口或跨线程建立连接。
const command = (session, method, params) => session instanceof promises.Session
  ? session.post(method, params)
  : new Promise((resolve, reject) => {
    session.post(method, params, (error, result) => error ? reject(error) : resolve(result))
  })

assert.equal(process.execArgv.includes('--experimental-inspector-network-resource'), false)
// 再次断开不影响后续本地会话。参数错误优先于连接状态，协议错误保留错误码与可打印文本。
for (const api of [inspector, promises]) {
  const client = new api.Session()
  const disconnected = error => error.code === 'ERR_INSPECTOR_NOT_CONNECTED' &&
    String(error) === 'Error [ERR_INSPECTOR_NOT_CONNECTED]: Session is not connected'
  assert.equal(client.disconnect(), undefined)
  await assert.rejects(command(client, null, 1), { code: 'ERR_INVALID_ARG_TYPE', message: /"method"/ })
  await assert.rejects(command(client, 'Runtime.disable', []), { code: 'ERR_INVALID_ARG_TYPE', message: /"params"/ })
  await assert.rejects(command(client, 'Runtime.disable'), disconnected)
  const invalid = { code: 'ERR_INVALID_ARG_TYPE', message: /"callback"/ }
  if (api === promises) await assert.rejects(client.post('Runtime.disable', {}, 'bad'), invalid)
  else assert.throws(() => client.post('Runtime.disable', {}, 'bad'), invalid)
  for (let cycle = 0; cycle < 2; cycle++) {
    client.connect()
    try {
      assert.throws(() => client.connect(), error => error.code === 'ERR_INSPECTOR_ALREADY_CONNECTED' &&
        String(error) === 'Error [ERR_INSPECTOR_ALREADY_CONNECTED]: The inspector session is already connected')
      await assert.rejects(command(client, 'Runtime.releaseObject', {}), error =>
        String(error) === 'Error [ERR_INSPECTOR_COMMAND]: Inspector error -32602: Invalid parameters')
      assert.deepEqual(await command(client, 'Runtime.disable', false), {})
      if (api === promises) await assert.rejects(client.post('Runtime.disable', {}, 'bad'), invalid)
      else assert.throws(() => client.post('Runtime.disable', {}, 'bad'), invalid)
    } finally {
      assert.equal(client.disconnect(), undefined)
      assert.equal(client.disconnect(), undefined)
    }
    await assert.rejects(command(client, 'Runtime.disable'), disconnected)
  }
}

for (const api of [inspector, promises]) {
  const { Session } = api
  assert.equal(api.url(), undefined)
  assert.throws(() => api.waitForDebugger(), error => error.code === 'ERR_INSPECTOR_NOT_ACTIVE' &&
    String(error) === 'Error [ERR_INSPECTOR_NOT_ACTIVE]: Inspector is not active')
  assert.throws(() => api.Network.loadingFinished('invalid'), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => api.DOMStorage.domStorageItemsCleared(null), { code: 'ERR_INVALID_ARG_TYPE' })
  {
    let warning
    function observe(value) {
      if (value.message.includes('--experimental-inspector-network-resource')) warning = value
    }
    process.on('warning', observe)
    try {
      api.NetworkResources.put('data:text/plain,local', 'local')
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(warning?.name, 'Warning')
    } finally {
      process.off('warning', observe)
    }
  }
  const session = new Session()
  assert.ok(session instanceof Session.EventEmitter)
  assert.throws(() => session.connectToMainThread(), { code: 'ERR_INSPECTOR_NOT_WORKER' })
  assert.equal(Session.usingDomains, events.usingDomains)
  assert.equal(Session.captureRejections, events.captureRejections)
  assert.equal(Session.captureRejectionSymbol, events.captureRejectionSymbol)
  assert.equal(Session.errorMonitor, events.errorMonitor)
  assert.equal(Session.kMaxEventTargetListeners, events.kMaxEventTargetListeners)
  assert.equal(Session.kMaxEventTargetListenersWarned, events.kMaxEventTargetListenersWarned)
  Session.init.call(session)
  assert.equal(session.getMaxListeners(), Session.defaultMaxListeners)
  assert.equal(session.setMaxListeners(12), session)
  assert.equal(Session.getMaxListeners(session), 12)
  Session.setMaxListeners(15, session)
  assert.equal(session.getMaxListeners(), 15)
  const resource = new Session.EventEmitterAsyncResource({ name: 'InspectorEvents' })
  const event = 'Runtime.consoleAPICalled'
  const reports = []
  resource.on('record', (type, value) => reports.push([type, value]))
  const receive = ({ params }) => resource.emit('record', params.type, params.args[0].value)
  session.connect()
  try {
    await assert.rejects(command(session, 'Network.loadNetworkResource', { url: 'data:text/plain,local' }), {
      code: 'ERR_INSPECTOR_COMMAND',
      message: /Network resource loading is not enabled.*--experimental-inspector-network-resource flag to be set/,
    })
    await command(session, 'Runtime.discardConsoleEntries')
    await command(session, 'Runtime.enable')
    const order = []
    const regular = message => order.push(['on', message])
    const front = message => order.push(['front', message])
    const first = message => order.push(['first', message])
    const once = message => order.push(['once', message])
    assert.equal(session.on(event, regular), session)
    assert.equal(session.addListener(event, receive), session)
    assert.equal(session.prependListener(event, front), session)
    assert.equal(session.once(event, once), session)
    assert.equal(session.prependOnceListener(event, first), session)
    assert.deepEqual(session.eventNames(), [event])
    assert.equal(Session.listenerCount(session, event), 5)
    assert.equal(session.listenerCount(event, front), 1)
    assert.deepEqual(session.listeners(event), [first, front, regular, receive, once])
    assert.deepEqual(Session.getEventListeners(session, event), session.listeners(event))
    assert.equal(session.rawListeners(event)[0].listener, first)
    const firstNotification = Session.once(session, 'inspectorNotification')
    const queued = Session.on(session, event)
    try {
      api.console.info('first')
      const [notification] = await firstNotification
      assert.equal(notification.method, event)
      assert.equal((await queued.next()).value[0], notification)
      assert.deepEqual(order.map(([name]) => name), ['first', 'front', 'on', 'once'])
      assert.ok(order.every(([, message]) => message === notification))
      assert.equal(session.removeListener(event, front), session)
      assert.equal(session.off(event, regular), session)
      api.console.warn('second')
      assert.equal((await queued.next()).value[0].params.type, 'warning')
      assert.equal(order.length, 4)
      assert.deepEqual(reports, [['info', 'first'], ['warning', 'second']])
    } finally {
      await queued.return()
    }
    assert.equal(session.listenerCount(event), 1)
    const controller = new AbortController()
    const subscription = Session.addAbortListener(controller.signal, () => session.removeAllListeners(event))
    controller.abort()
    subscription[Symbol.dispose]()
    assert.equal(session.listenerCount(event), 0)
    assert.equal(session.emit(event, order[0][1]), false)

    // 协议拒绝走 post 的错误通道，调用者可按需转发给 EventEmitter 的监控器和错误处理函数。
    const errors = []
    session.once(Session.errorMonitor, error => errors.push(['monitor', error]))
    session.once('error', error => errors.push(['error', error]))
    const failure = await command(session, 'Runtime.unknownLocalMethod').catch(error => error)
    assert.equal(failure.code, 'ERR_INSPECTOR_COMMAND')
    assert.equal(session.emit('error', failure), true)
    assert.deepEqual(errors.map(([name]) => name), ['monitor', 'error'])
    assert.ok(errors.every(([, value]) => value === failure))

    // 两种协议域独立启停。回放时重新关联控制台对象，丢弃历史时释放这些引用。
    await command(session, 'Runtime.discardConsoleEntries')
    await command(session, 'Runtime.disable')
    const messages = []
    const argumentsSeen = []
    session.on('Console.messageAdded', message => messages.push(message.params.message))
    session.on(event, message => argumentsSeen.push(message.params))
    await command(session, 'Console.enable')
    api.console.log('record', 42, null)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].source, 'console-api')
    assert.equal(messages[0].text, 'record 42 null')
    assert.equal(argumentsSeen.length, 0)
    await command(session, 'Runtime.enable')
    assert.equal(argumentsSeen.length, 1)
    assert.equal(argumentsSeen[0].args[1].value, 42)
    api.console.context('local').warn('context')
    assert.match(argumentsSeen.at(-1).context, /^local#\d+$/)
    assert.equal(messages.at(-1).level, 'warning')
    const recursive = ['one', null, 2n]
    recursive.push(recursive)
    api.console.error(recursive, new TypeError('example'))
    assert.equal(messages.at(-1).level, 'error')
    assert.equal(messages.at(-1).text, 'one,,2n, TypeError: example')
    await command(session, 'Console.disable')
    api.console.log({ count: 1 })
    assert.equal(messages.length, 3)
    const objectId = argumentsSeen.at(-1).args[0].objectId
    const response = await command(session, 'Runtime.getProperties', { objectId, ownProperties: true })
    assert.equal(response.result.find(item => item.name === 'count').value.value, 1)
    await command(session, 'Runtime.discardConsoleEntries')
    await assert.rejects(command(session, 'Runtime.getProperties', { objectId }), { code: 'ERR_INSPECTOR_COMMAND' })
    const count = argumentsSeen.length
    await command(session, 'Runtime.disable')
    await command(session, 'Runtime.enable')
    assert.equal(argumentsSeen.length, count)
    session.disconnect()
    api.console.info('after disconnect')
    assert.equal(argumentsSeen.length, count)
    assert.equal(session.removeAllListeners(), session)
    assert.deepEqual(session.eventNames(), [])
  } finally {
    resource.emitDestroy()
    session.disconnect()
  }
}
'ok'
