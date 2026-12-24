// 同一组请求只访问测试进程的两个回环端口，分别记录代理和直连收到的字段。
module.exports = async function exchange(origin, proxy) {
  const assert = require('node:assert/strict')
  const http = require('node:http')
  const { once } = require('node:events')
  const { text } = require('node:stream/consumers')
  const url = new URL(origin)
  const response = await fetch(origin + '/fetch')
  assert.deepStrictEqual(response.headers.getSetCookie(), ['a=1', 'b=2'])
  assert.equal(await response.text(), 'direct')
  const cases = [
    ['*.127.0.0.1', 'proxy'], ['0.0.0.0 - 127.0.0.1', 'direct'], ['.127.0.0.1', 'direct'],
    ['*.0.0.1', 'direct'], ['127.0.0.2-127.0.0.9', 'proxy'], [' localhost , ' + url.host, 'direct'],
    ['127.0.0.1:1', 'proxy'], ['*', 'direct'],
  ]
  for (const [index, [rule, route]] of cases.entries()) {
    const revoke = http.setGlobalProxyFromEnv({ http_proxy: proxy, NO_PROXY: rule })
    try {
      const request = http.request(origin + '/check-' + index, {
        method: 'report', joinDuplicateHeaders: index % 2 === 0,
        headers: { Host: url.host, Connection: 'close', 'Content-Length': 1, 'X-Repeat': ['a', 'b'] },
      })
      const pending = once(request, 'response')
      request.end('x')
      const [message] = await pending
      assert.equal(await text(message), route)
      assert.equal(message.httpVersion, '1.1')
      assert.deepStrictEqual(message.headers['set-cookie'], ['a=1', 'b=2'])
      assert.deepStrictEqual(message.headersDistinct['x-test'], ['one', 'two'])
      assert.equal(message.headers['x-test'], 'one, two')
      assert.deepStrictEqual(message.rawHeaders.slice(0, 4), ['X-Test', 'one', 'x-test', 'two'])
      assert.equal(message.headers['content-type'], index % 2 === 0 ? 'text/plain, test/value' : 'text/plain')
      assert.deepStrictEqual(message.trailersDistinct['x-result'], ['one', 'two'])
      assert.equal(message.trailers['x-result'], 'one, two')
    } finally {
      revoke()
    }
  }
  return 'ok'
}
