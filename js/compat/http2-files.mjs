// 两端使用内存双工流。文件只从本次测试的授权目录或内存卷读取，不创建网络端点。
async function exchangeFiles(require, name, size) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const { duplexPair } = require('node:stream')
  const http2 = require('node:http2')
  const fs = require('node:fs')
  const expected = await fs.promises.readFile(name)
  assert.equal(expected.length, size)
  const handle = await fs.promises.open(name, 'r')
  const [left, right] = duplexPair()
  const service = http2.createServer()
  const accepted = once(service, 'session')
  service.emit('connection', right)
  const client = http2.connect('http://unit.invalid', { createConnection: () => left })
  const [server] = await accepted
  async function request(dispatch, method = 'GET') {
    const incoming = once(service, 'stream')
    const req = client.request({ ':method': method })
    const [stream] = await incoming
    const parts = []
    let headers
    let trailers
    req.on('response', fields => { headers = fields })
    req.on('trailers', fields => { trailers = fields })
    req.on('data', chunk => parts.push(chunk))
    const done = once(req, 'end')
    assert.equal(stream.bufferSize, 0)
    assert.equal(stream.sentHeaders, undefined)
    assert.equal(stream.sentTrailers, undefined)
    assert.equal(stream.sentInfoHeaders, undefined)
    assert.equal(stream.respondWithFD.length, 3)
    assert.equal(stream.respondWithFile.length, 3)
    assert.equal(req.sentHeaders[':method'], method)
    dispatch(stream)
    await done
    return { stream, headers, trailers, body: Buffer.concat(parts) }
  }
  try {
    assert.equal(server.server, service)
    const file = await request(stream => {
      assert.equal(stream.respondWithFile(name, { 'x-input': 'file' }, {
        sendDate: false, waitForTrailers: true,
        statCheck(stat, headers) {
          assert.equal(this, stream)
          assert.equal(arguments.length, 2)
          assert.equal(stat.isFile(), true)
          assert.equal(stat.size, size)
          assert.equal(headers[':status'], 200)
          headers['x-checked'] = 'yes'
        },
      }), undefined)
      assert.equal(stream.headersSent, false)
      stream.once('wantTrailers', () => stream.sendTrailers({ 'x-end': 'done' }))
    })
    assert.equal(file.headers['content-length'], String(size))
    assert.equal(file.headers['x-input'], 'file')
    assert.equal(file.headers['x-checked'], 'yes')
    assert.equal(file.headers.date, undefined)
    assert.equal(file.stream.sentHeaders['content-length'], size)
    assert.equal(file.trailers['x-end'], 'done')
    assert.equal(file.stream.sentTrailers['x-end'], 'done')
    assert.ok(file.body.equals(expected))
    const range = await request(stream => {
      stream.respondWithFile(name, {}, { offset: size - 4, length: 8 })
    })
    assert.equal(range.headers['content-length'], '4')
    assert.deepEqual(range.body, expected.subarray(-4))

    // 显式数字描述符不自动添加长度，不关闭调用者的句柄。statCheck 可重写偏移和长度。
    const direct = await request(stream => {
      assert.equal(stream.respondWithFD(handle.fd, {}, { offset: 11, length: 9 }), undefined)
      assert.equal(stream.headersSent, true)
      assert.equal(stream.writableEnded, true)
      assert.equal(stream.bufferSize, 1)
    })
    assert.equal(direct.headers['content-length'], undefined)
    assert.deepEqual(direct.body, expected.subarray(11, 20))
    const borrowed = await request(stream => {
      stream.respondWithFD(handle, {}, {
        statCheck(stat, headers, options) {
          assert.equal(this, stream)
          assert.equal(stat.size, size)
          assert.deepEqual(options, { offset: 0, length: -1 })
          options.offset = 17
          options.length = 7
          headers['content-length'] = 7
        },
      })
      assert.equal(stream.headersSent, false)
    })
    assert.deepEqual(borrowed.body, expected.subarray(17, 24))
    assert.equal((await handle.stat()).size, size)
    const cancelled = await request(stream => {
      stream.respondWithFile(name, {}, {
        statCheck() {
          stream.respond({ ':status': 304 })
          return false
        },
      })
    })
    assert.equal(cancelled.headers[':status'], 304)
    assert.equal(cancelled.body.length, 0)
    for (const [path, code] of [['absent.dat', 'ENOENT'], ['files', 'ERR_HTTP2_SEND_FILE']]) {
      const fallback = await request(stream => {
        stream.respondWithFile(path, {}, {
          onError(error) {
            stream.respond({ ':status': 404, 'x-error': error.code })
            stream.end('no file')
          },
        })
      })
      assert.equal(fallback.headers[':status'], 404)
      assert.equal(fallback.headers['x-error'], code)
      assert.equal(fallback.body.toString(), 'no file')
    }
    await request(stream => {
      assert.throws(() => stream.respondWithFD({ fd: handle.fd }), { code: 'ERR_INVALID_ARG_TYPE' })
      for (const [method, source] of [['respondWithFD', handle], ['respondWithFile', name]]) {
        for (const options of [{ offset: 'bad' }, { length: null }, { statCheck: true }]) {
          assert.throws(() => stream[method](source, {}, options), { code: 'ERR_INVALID_ARG_VALUE' })
        }
        for (const status of [204, 205, 304]) {
          assert.throws(() => stream[method](source, { ':status': status }), { code: 'ERR_HTTP2_PAYLOAD_FORBIDDEN' })
        }
      }
      stream.respond()
      assert.throws(() => stream.respondWithFD(handle), { code: 'ERR_HTTP2_HEADERS_SENT' })
      stream.end()
    })
    await request(stream => {
      assert.throws(() => stream.respondWithFile(name), { code: 'ERR_HTTP2_PAYLOAD_FORBIDDEN' })
      stream.respond()
    }, 'HEAD')
    // 窗口小于文件，第一块抵达后立即复位。会话应可继续服务，调用方的句柄仍然可用。
    await new Promise((resolve, reject) => {
      client.settings({ initialWindowSize: 4096 }, error => error ? reject(error) : resolve())
    })
    for (const method of ['respondWithFile', 'respondWithFD']) {
      const ready = once(service, 'stream')
      const pending = client.request()
      const [stream] = await ready
      const closed = once(stream, 'close')
      pending.once('data', () => pending.close(http2.constants.NGHTTP2_CANCEL))
      stream[method](method === 'respondWithFile' ? name : handle)
      await closed
      assert.equal(stream.rstCode, http2.constants.NGHTTP2_CANCEL)
      assert.throws(() => stream[method](name), { code: 'ERR_HTTP2_INVALID_STREAM' })
    }
    assert.equal((await handle.stat()).size, size)
    const last = await request(stream => stream.respondWithFile(name, {}, { length: 0 }))
    assert.equal(last.headers['content-length'], '0')
    assert.equal(last.body.length, 0)
    return 'ok'
  } finally {
    client.destroy()
    server.destroy()
    service.close()
    await handle.close()
  }
}

export function http2FileCases() {
  const name = 'files/body.dat'
  const bytes = Buffer.alloc(131329)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >>> 8)) & 255
  const apis = ['node:http2.createServer', 'node:http2.connect', 'node:stream.duplexPair', 'node:fs.promises.open',
    'node:fs.promises.readFile', 'node:events.once']
  return ['memory', 'files'].map(mode => {
    const id = 'integration/http2-file-' + mode
    return {
      id, mode, filename: id + '.cjs', category: 'integration',
      modules: ['node:http2', 'node:stream', 'node:fs', 'node:events'],
      apis, verifiedApis: apis, verificationTypes: Object.fromEntries(apis.map(path => [path, 'call'])),
      fixtures: [{ path: name, base64: bytes.toString('base64') }],
      source: 'return await (' + exchangeFiles + ')(require, ' + JSON.stringify(name) + ', ' + bytes.length + ')',
    }
  })
}
