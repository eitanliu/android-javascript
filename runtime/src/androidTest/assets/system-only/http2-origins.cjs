const assert = require('node:assert/strict')
const { once } = require('node:events')
const h2 = require('node:http2')

// 两个测试来源只用于帧和请求头，不解析域名，也不在首次回环连接之外另行拨号。
const advertised = ['https://first.invalid', 'https://second.invalid:8443']

async function listen(options) {
  const server = h2.createSecureServer({ ...options, ALPNProtocols: ['h2'] })
  const finished = Promise.withResolvers()
  let session
  server.on('sessionError', finished.reject)
  server.on('stream', (stream, headers) => {
    stream.on('error', finished.reject)
    try {
      session ??= stream.session
      assert.equal(stream.session, session)
      assert.equal(session.encrypted, true)
      assert.equal(session.alpnProtocol, 'h2')
      assert.equal(headers[':scheme'], 'https')
      const path = headers[':path']
      if (path === '/offer') {
        session.origin('https://FIRST.invalid:443/path', new URL(advertised[1] + '/a'))
        session.origin(advertised[0])
      } else if (path === '/remove') {
        assert.equal(headers[':authority'], 'first.invalid')
      } else {
        assert.equal(path, '/done')
        stream.once('finish', () => finished.resolve('ok'))
      }
      stream.respond({ ':status': path === '/remove' ? 421 : 200 })
      stream.end(path)
    } catch (failure) {
      finished.reject(failure)
      stream.destroy()
    }
  })
  const ready = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await ready
  return {
    port: server.address().port,
    result: finished.promise.catch(error => String(error.stack || error)),
    async close() {
      session?.destroy()
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}

async function receive(port, options = {}) {
  const client = h2.connect('https://127.0.0.1:' + port, options)
  const initial = 'https://' + (options.servername || '127.0.0.1') + ':' + port
  const notifications = []
  client.on('origin', values => notifications.push({ values, snapshot: client.originSet }))
  async function roundTrip(path, status, headers = {}) {
    const stream = client.request({ ':path': path, ...headers })
    const reply = once(stream, 'response')
    const chunks = []
    stream.on('data', chunk => chunks.push(chunk))
    const done = once(stream, 'end')
    const [[fields]] = await Promise.all([reply, done])
    assert.equal(fields[':status'], status)
    assert.equal(Buffer.concat(chunks).toString(), path)
  }
  try {
    await once(client, 'connect')
    assert.equal(client.encrypted, true)
    assert.equal(client.alpnProtocol, 'h2')
    assert.deepEqual(client.originSet, [initial])
    await roundTrip('/offer', 200)
    assert.deepEqual(notifications, [
      { values: advertised, snapshot: [initial, ...advertised] },
      { values: [advertised[0]], snapshot: [initial, ...advertised] },
    ])
    const copy = client.originSet
    copy.length = 0
    assert.deepEqual(client.originSet, [initial, ...advertised])
    await roundTrip('/remove', 421, { ':authority': 'first.invalid' })
    assert.deepEqual(client.originSet, [initial, advertised[1]])
    await roundTrip('/done', 200)
    assert.deepEqual(client.originSet, [initial, advertised[1]])
    assert.equal(notifications.length, 2)
  } finally {
    client.destroy()
  }
  assert.equal(client.originSet, undefined)
  return 'ok'
}

module.exports = { listen, receive }
