const assert = require('node:assert/strict')
const inspector = require('node:inspector')
const promises = require('node:inspector/promises')

// 不开启监听或网络检查。data: 名称只作为当前脚本注册表中的键，内容与名称刻意不同。
assert.ok(process.execArgv.includes('--experimental-inspector-network-resource'))
assert.equal(process.execArgv.includes('--experimental-network-inspection'), false)
assert.equal(process.execArgv.includes('--experimental-storage-inspection'), false)
for (const api of [inspector, promises]) {
  assert.equal(api.url(), undefined)
  const session = new api.Session()
  const post = (method, params) => api === promises ? session.post(method, params) :
    new Promise((resolve, reject) => {
      session.post(method, params, (error, value) => error ? reject(error) : resolve(value))
    })
  const url = 'data:text/plain,' + (api === promises ? 'promise' : 'callback')
  const load = () => post('Network.loadNetworkResource', { url })
  const read = options => post('IO.read', { handle: url, ...options })
  session.connect()
  try {
    assert.throws(() => api.NetworkResources.put(null, 'x'), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.throws(() => api.NetworkResources.put(url, 42), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.deepEqual(await load(), { resource: { success: false } })
    api.NetworkResources.put(url, '')
    assert.deepEqual(await load(), { resource: { success: false } })
    assert.equal(api.NetworkResources.put(url, 'AB中文:42'), undefined)
    const expected = { resource: { success: true, stream: url } }
    assert.deepEqual(await load(), expected)
    assert.deepEqual(await read({ size: 2 }), { data: 'AB', eof: false })
    // 显式定位不推进顺序游标。读到半个 UTF-8 码点时不引入替换字符。
    assert.deepEqual(await read({ offset: 5, size: 3 }), { data: '文', eof: false })
    assert.deepEqual(await read({ offset: 1, size: 2 }), { data: 'B', eof: false })
    assert.deepEqual(await read({ offset: 3, size: 5 }), { data: '文', eof: false })
    assert.deepEqual(await read({ size: 0 }), { data: '', eof: false })
    await assert.rejects(read({ size: 1.5 }), { code: 'ERR_INSPECTOR_COMMAND', message: /-32602/ })
    await assert.rejects(read({ offset: '1' }), { code: 'ERR_INSPECTOR_COMMAND', message: /-32602/ })
    assert.deepEqual(await read({ size: 3 }), { data: '中', eof: false })
    assert.deepEqual(await load(), expected)
    assert.deepEqual(await read(), { data: '文:42', eof: false })
    assert.deepEqual(await read(), { data: '', eof: true })
    assert.deepEqual(await post('IO.close', { handle: url }), {})
    assert.deepEqual(await load(), { resource: { success: false } })
    assert.deepEqual(await read({ offset: 0 }), { data: '', eof: true })
  } finally {
    session.disconnect()
  }
  assert.equal(api.url(), undefined)
}
'ok'
