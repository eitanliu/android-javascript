const assert = require('node:assert/strict')
const callback = require('node:inspector')
const promises = require('node:inspector/promises')

// 两个实验选项由控制器显式传入。仅发送内存中的协议消息，不打开调试端口或读写真实存储。
assert.ok(process.execArgv.includes('--experimental-network-inspection'))
assert.ok(process.execArgv.includes('--experimental-storage-inspection'))
for (const api of [callback, promises]) {
  const { Session, Network, DOMStorage } = api
  const session = new Session()
  const post = (method, params) => api === promises ? session.post(method, params) :
    new Promise((resolve, reject) => {
      session.post(method, params, (error, result) => error ? reject(error) : resolve(result))
    })
  const messages = []
  session.on('inspectorNotification', event => messages.push(event))
  session.connect()
  try {
    const storageId = { isLocalStorage: false, securityOrigin: '', storageKey: 'fixture' }
    const snapshot = () => post('DOMStorage.getDOMStorageItems', { storageId })
    DOMStorage.registerStorage({ isLocalStorage: false, storageMap: { initial: 'one' } })
    await assert.rejects(snapshot(), { code: 'ERR_INSPECTOR_COMMAND', message: /not enabled/ })
    await post('DOMStorage.enable')
    assert.deepEqual(await snapshot(), { entries: [['initial', 'one']] })
    DOMStorage.domStorageItemAdded({ storageId, key: 'visible', newValue: 'a' })
    DOMStorage.domStorageItemUpdated({ storageId, key: 'visible', oldValue: 'a', newValue: 'b' })
    DOMStorage.domStorageItemRemoved({ storageId, key: 'visible' })
    DOMStorage.domStorageItemsCleared({ storageId })
    assert.deepEqual(messages.map(item => item.method), [
      'DOMStorage.domStorageItemAdded', 'DOMStorage.domStorageItemUpdated',
      'DOMStorage.domStorageItemRemoved', 'DOMStorage.domStorageItemsCleared',
    ])
    assert.deepEqual(messages[1].params, { storageId, key: 'visible', oldValue: 'a', newValue: 'b' })
    assert.deepEqual(await snapshot(), { entries: [['initial', 'one']] })
    await post('DOMStorage.disable')
    DOMStorage.domStorageItemAdded({ storageId, key: 'disabled', newValue: 'off' })
    assert.equal(messages.length, 5)
    assert.equal(messages[4].params.key, 'disabled')
    await assert.rejects(snapshot(), { code: 'ERR_INSPECTOR_COMMAND', message: /not enabled/ })
    await post('DOMStorage.enable')
    assert.deepEqual(await snapshot(), { entries: [['initial', 'one']] })
    await post('DOMStorage.disable')

    messages.length = 0
    await post('Network.enable')
    for (const text of [true, false]) {
      const id = { requestId: text ? 'fixture-text' : 'fixture-bytes' }
      const url = 'data:text/plain,local'
      const charset = text ? 'utf-8' : undefined
      Network.requestWillBeSent({
        ...id, timestamp: 1, wallTime: 2, charset, request: { url, method: 'POST', headers: {}, hasPostData: true },
      })
      const data = Buffer.from(text ? '中文' : [0, 255, 4])
      Network.dataSent({ ...id, timestamp: 2, dataLength: data.length, data })
      Network.dataSent({ ...id, finished: true })
      Network.responseReceived({
        ...id, timestamp: 3, type: 'Fetch', response: { url, status: 200, statusText: 'OK', headers: {}, charset },
      })
      Network.dataReceived({ ...id, timestamp: 4, dataLength: data.length, encodedDataLength: data.length, data })
      await assert.rejects(post('Network.getResponseBody', id), { code: 'ERR_INSPECTOR_COMMAND', message: /not finished/ })
      Network.loadingFinished({ ...id, timestamp: 5 })
      if (text) assert.deepEqual(await post('Network.getRequestPostData', id), { postData: '中文' })
      else await assert.rejects(post('Network.getRequestPostData', id), {
        code: 'ERR_INSPECTOR_COMMAND', message: /binary request body/,
      })
      assert.deepEqual(await post('Network.getResponseBody', id), {
        body: text ? '中文' : data.toString('base64'), base64Encoded: !text,
      })
      await assert.rejects(post('Network.getResponseBody', id), { code: 'ERR_INSPECTOR_COMMAND', message: /Request not found/ })
    }
    assert.deepEqual(messages.map(item => item.method), [
      'Network.requestWillBeSent', 'Network.responseReceived', 'Network.loadingFinished',
      'Network.requestWillBeSent', 'Network.responseReceived', 'Network.loadingFinished',
    ])
    assert.equal(messages[0].params.request.hasPostData, true)
    assert.equal(messages[0].params.initiator.type, 'script')
    assert.equal(messages[1].params.response.charset, 'utf-8')
    assert.equal(messages[4].params.response.charset, '')
    messages.length = 0
    const failed = { requestId: 'local-failure' }
    Network.requestWillBeSent({
      ...failed, timestamp: 1, wallTime: 2, request: { url: 'data:,test', method: 'GET', headers: {} },
    })
    Network.loadingFailed({ ...failed, timestamp: 2, type: 'Fetch', errorText: 'fixture' })
    await assert.rejects(post('Network.getResponseBody', failed), { code: 'ERR_INSPECTOR_COMMAND', message: /Request not found/ })
    const socket = { requestId: 'socket-event' }
    Network.webSocketCreated({ ...socket, url: 'ws://fixture.invalid/' })
    Network.webSocketHandshakeResponseReceived({
      ...socket, timestamp: 3, response: { status: 101, statusText: 'Switching Protocols', headers: {} },
    })
    Network.webSocketClosed({ ...socket, timestamp: 4 })
    assert.deepEqual(messages.map(item => item.method), [
      'Network.requestWillBeSent', 'Network.loadingFailed', 'Network.webSocketCreated',
      'Network.webSocketHandshakeResponseReceived', 'Network.webSocketClosed',
    ])
    assert.equal(messages[1].params.errorText, 'fixture')
    assert.equal(messages[3].params.response.status, 101)
    await post('Network.disable')
    Network.webSocketCreated({ requestId: 'disabled', url: 'ws://fixture.invalid/' })
    assert.equal(messages.length, 5)
  } finally {
    session.disconnect()
  }
}
'ok'
