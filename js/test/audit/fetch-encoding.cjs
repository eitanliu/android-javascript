const zlib = require('node:zlib')

// 由原生 Node 生成字节，两个客户端使用同一批输入。首段是 gzip 写入 Pi 和空格后执行 Z_SYNC_FLUSH 的结果。
function samples() {
  const text = Buffer.from('Pi 你好')
  const gzip = zlib.gzipSync(text)
  const first = Buffer.from('H4sIAAAAAAAAEwrIVAAAAAD//w==', 'base64')
  const last = Buffer.from('e7J3wdOlewE2ziJ1CQAAAA==', 'base64')
  const stream = { encoding: 'gzip', bytes: Buffer.concat([first, last]), split: first.length }
  return {
    stream,
    cancel: stream,
    discard: stream,
    gzip: { encoding: 'gzip', bytes: gzip },
    deflate: { encoding: 'deflate', bytes: zlib.deflateSync(text) },
    raw: { encoding: 'deflate', bytes: zlib.deflateRawSync(text) },
    brotli: { encoding: 'br', bytes: zlib.brotliCompressSync(text) },
    zstd: { encoding: 'zstd', bytes: zlib.zstdCompressSync(text) },
    stacked: { encoding: 'deflate, gzip', bytes: zlib.gzipSync(zlib.deflateSync(text)) },
    unknown: { encoding: 'gzip, custom', bytes: gzip },
    empty: { encoding: 'gzip', bytes: Buffer.alloc(0) },
    truncated: { encoding: 'gzip', bytes: gzip.subarray(0, -2) },
    invalid: { encoding: 'gzip', bytes: Buffer.from('invalid') },
    concatenated: { encoding: 'gzip', bytes: Buffer.concat([gzip, gzip]) },
    explicit: { encoding: 'x-gzip', bytes: gzip, accept: 'identity' },
    range: { encoding: 'gzip', bytes: gzip, accept: 'deflate, identity' },
    node: { encoding: 'gzip', bytes: gzip },
  }
}

// fetch 解压并保留传输头。普通 http.get 应该把原始压缩数据交给应用处理。
async function check(origin, name, received) {
  const assert = require('node:assert/strict')
  const url = origin + '/' + name
  if (name === 'node') {
    const http = origin.startsWith('https:') ? require('node:https') : require('node:http')
    const { buffer } = require('node:stream/consumers')
    const response = await new Promise((resolve, reject) => http.get(url, resolve).on('error', reject))
    const raw = await buffer(response)
    assert.equal(response.headers['content-encoding'], 'gzip')
    assert.equal(Number(response.headers['content-length']), raw.length)
    assert.equal(zlib.gunzipSync(raw).toString(), 'Pi 你好')
    return 'ok'
  }
  const headers = {}
  if (name === 'explicit') headers['accept-encoding'] = 'identity'
  if (name === 'range') Object.assign(headers, { range: 'bytes=0-', 'accept-encoding': 'deflate' })
  const controller = new AbortController()
  const response = await fetch(url, { headers, signal: controller.signal })
  const length = Number(response.headers.get('content-length'))
  assert.equal(response.headers.get('content-encoding'), response.headers.get('x-original-encoding'))
  assert.equal(length, Number(response.headers.get('x-original-length')))
  if (name === 'stream' || name === 'cancel' || name === 'discard') {
    const reader = response.body.getReader({ mode: 'byob' })
    const first = await reader.read(new Uint8Array(32))
    assert.equal(new TextDecoder().decode(first.value), 'Pi ')
    if (name === 'cancel') controller.abort()
    if (name === 'discard') await reader.cancel()
    await received()
    if (name === 'cancel') await assert.rejects(reader.read(new Uint8Array(8)), { name: 'AbortError' })
    else if (name === 'discard') assert.equal((await reader.read(new Uint8Array(8))).done, true)
    else {
      reader.releaseLock()
      assert.equal(await require('node:stream/consumers').text(response.body), '你好')
    }
  } else if (name === 'invalid') {
    await assert.rejects(response.text(), error => error instanceof TypeError &&
      error.message === 'terminated' && error.cause.code === 'Z_DATA_ERROR')
  } else if (name === 'unknown') {
    const raw = await response.bytes()
    assert.equal(raw.length, length)
    assert.equal(zlib.gunzipSync(raw).toString(), 'Pi 你好')
  } else {
    const expected = name === 'empty' ? '' : name === 'concatenated' ? 'Pi 你好Pi 你好' : 'Pi 你好'
    assert.equal(await response.text(), expected)
  }
  return 'ok'
}

module.exports = { samples, check }
