// 原生 Node.js 和 Android 使用相同的请求、读取与中断断言。服务端等首段回执才会继续发送。
module.exports = async function observe(origin, mode, direct, received, tlsOptions = {}) {
  const assert = require('node:assert/strict')
  const secure = origin.startsWith('https:')
  const api = require(secure ? 'node:https' : 'node:http')
  const controller = new AbortController()
  const options = { ...tlsOptions, signal: controller.signal }
  if (direct) options.createConnection = settings => require(secure ? 'node:tls' : 'node:net').connect(settings)
  else options.agent = false
  const order = []
  const responseErrors = []
  const requestErrors = []
  let body = ''
  let response
  let progress
  let acknowledged
  await new Promise((resolve, reject) => {
    let closed = 0
    const done = () => { if (++closed === 2) resolve() }
    const req = api.get(origin + '/' + mode, options, res => {
      response = res
      order.push('response')
      progress = [res.complete, res.aborted, res.signal.aborted, res.rawTrailers.length, res.req === req]
      res.on('aborted', () => order.push('aborted'))
      res.signal.addEventListener('abort', () => order.push('signal'))
      res.on('error', error => {
        order.push('error')
        responseErrors.push(error.code)
      })
      res.on('close', () => {
        order.push('close')
        done()
      })
      res.on('end', () => order.push('end'))
      res.setEncoding('utf8')
      res.on('data', chunk => {
        body += chunk
        if (acknowledged || body.length < 2) return
        order.push('first')
        if (body !== 'Pi' || res.complete || res.rawTrailers.length) {
          reject(Error('First chunk was not delivered before completion'))
          return
        }
        if (mode === 'destroy') res.destroy()
        if (mode === 'cancel') controller.abort()
        acknowledged = Promise.resolve(received(body))
        acknowledged.catch(reject)
      })
    })
    req.on('error', error => {
      if (!response) reject(error)
      else requestErrors.push(error.code)
    })
    req.on('close', done)
  })
  await acknowledged
  assert.deepEqual(progress, [false, false, false, 0, true])
  assert.equal(response.statusCode, 200)
  assert.equal(response.url, '')
  assert.equal(response.method, null)
  assert.equal(response.headers['x-test'], 'stream')
  assert.equal(response.destroyed, true)
  assert.deepEqual(requestErrors, mode === 'cancel' ? ['ABORT_ERR'] : [])
  if (mode === 'normal') {
    assert.deepEqual(order, ['response', 'first', 'end', 'close'])
    assert.deepEqual(responseErrors, [])
    assert.equal(body, 'Pi你好')
    assert.equal(response.trailers['x-end'], 'one, two')
    assert.deepEqual(response.trailersDistinct['x-end'], ['one', 'two'])
    assert.deepEqual(response.rawTrailers, ['X-End', 'one', 'X-End', 'two'])
  } else {
    const aborted = ['response', 'first', 'aborted', 'signal']
    assert.deepEqual(order, [...aborted, ...(mode === 'destroy' ? [] : ['error']), 'close'])
    assert.deepEqual(responseErrors, mode === 'destroy' ? [] : ['ECONNRESET'])
    assert.equal(body, 'Pi')
  }
  assert.equal(response.complete, mode === 'normal')
  assert.equal(response.readableEnded, mode === 'normal')
  assert.equal(response.aborted, mode !== 'normal')
  assert.equal(response.signal.aborted, mode !== 'normal')
  return 'ok'
}
