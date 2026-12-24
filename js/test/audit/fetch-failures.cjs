// 用本地已关闭的端口和不同阶段断开的 HTTP 服务对照错误层级。
module.exports = async function failures(origin, closed) {
  const assert = require('node:assert/strict')
  const http = require('node:http')
  for (const [url, expected] of [[closed, 'ECONNREFUSED'], [origin + '/before', 'UND_ERR_SOCKET']]) {
    await assert.rejects(fetch(url), error => {
      assert.equal(error.name, 'TypeError')
      assert.equal(error.message, 'fetch failed')
      assert.equal(error.cause.code, expected)
      return true
    })
  }
  const response = await fetch(origin + '/truncated')
  assert.equal(response.type, 'basic')
  assert.equal(response.status, 200)
  assert.throws(() => response.headers.set('a', 'b'), TypeError)
  await assert.rejects(response.text(), error => {
    assert.equal(error.name, 'TypeError')
    assert.equal(error.message, 'terminated')
    assert.equal(error.cause.name, 'ResponseContentLengthMismatchError')
    assert.equal(error.cause.code, 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH')
    return true
  })
  const controller = new AbortController()
  const cancelled = await fetch(origin + '/cancel', { signal: controller.signal })
  controller.abort()
  await assert.rejects(cancelled.text(), error => error instanceof DOMException && error.name === 'AbortError')
  const code = await new Promise((resolve, reject) => {
    const request = http.get(origin + '/close', { agent: false }, () => reject(Error('Unexpected headers')))
    request.on('error', error => resolve(error.code))
  })
  assert.equal(code, 'ECONNRESET')
  return 'ok'
}
