// 发送端必须等到对端实际收到首段，才会产生第二段。
module.exports = async function send(origin, mode, wait, tlsOptions = {}) {
  const assert = require('node:assert/strict')
  const url = origin + '/' + mode
  const first = Buffer.from('Pi')
  const last = Buffer.from('你好')
  if (mode === 'stream' || mode === 'iterable' || mode === 'cancel') {
    const controller = new AbortController()
    let cancelled = false
    const body = mode === 'iterable' ? (async function* () {
      yield first
      await wait('body')
      yield last
    })() : new ReadableStream({
      start(source) {
        source.enqueue(first)
        if (mode === 'stream') {
          wait('body').then(() => {
            source.enqueue(last)
            source.close()
          }, error => source.error(error))
        }
      },
      cancel() { cancelled = true },
    })
    const result = fetch(url, { method: 'POST', duplex: 'half', body, signal: controller.signal })
    if (mode === 'cancel') {
      await wait('body')
      controller.abort()
      await assert.rejects(result, { name: 'AbortError' })
      return 'cancelled'
    }
    const response = await result
    assert.equal(cancelled, false)
    return response.text()
  }
  const { once } = require('node:events')
  const { text } = require('node:stream/consumers')
  const secure = origin.startsWith('https:')
  const transport = require(secure ? 'node:https' : 'node:http')
  const options = { ...tlsOptions, method: 'POST' }
  if (mode === 'direct') options.createConnection = settings => require(secure ? 'node:tls' : 'node:net').connect(settings)
  if (mode === 'fixed') options.headers = { 'Content-Length': first.length + last.length }
  const req = transport.request(url, options)
  const response = once(req, 'response')
  if (mode === 'flush') {
    req.flushHeaders()
    await wait('headers')
  }
  req.write(first)
  await wait('body')
  req.end(last)
  const [message] = await response
  return text(message)
}
