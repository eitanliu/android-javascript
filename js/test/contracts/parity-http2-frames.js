const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Duplex } = require('node:stream')
const http2 = require('node:http2')

// 只使用公开的 createConnection 接口。固定的对端字节独立于被测编码器，不访问网络。
function packet(type, flags, id, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(9)
  head.writeUIntBE(payload.length, 0, 3)
  head[3] = type
  head[4] = flags
  head.writeUInt32BE(id, 5)
  return Buffer.concat([head, payload])
}

// 头块包含 Huffman 字符串、重复 set-cookie 和 never-indexed 字段。
// 尾部的 c0 指向本连接动态表第 3 项 x-site，要求两个头块共享解码状态。
const block = Buffer.from('884085f2b20c92ff8cf1e3c2e5f23a6ba0ab90f4ff77833490077785a0754d016a1086f2b4e69242d503796573', 'hex')
const incoming = Buffer.concat([
  packet(4, 0, 0),
  packet(4, 1, 0),
  packet(1, 0, 1, block.subarray(0, 12)),
  packet(9, 4, 1, block.subarray(12)),
  packet(0, 8, 1, Buffer.from([2, 97, 98, 99, 0, 0])),
  packet(1, 5, 1, Buffer.from('c04085f2b487a8bf026f6b', 'hex')),
])
const sent = []
let offset = 24
let replied = false
const wire = new Duplex({
  read() {},
  write(chunk, encoding, done) {
    sent.push(Buffer.from(chunk))
    const bytes = Buffer.concat(sent)
    while (offset + 9 <= bytes.length) {
      const size = bytes.readUIntBE(offset, 3)
      if (offset + 9 + size > bytes.length) break
      const type = bytes[offset + 3]
      const id = bytes.readUInt32BE(offset + 5)
      offset += 9 + size
      if (type !== 1 || id !== 1 || replied) continue
      replied = true
      process.nextTick(() => {
        for (let start = 0; start < incoming.length; start += 7) this.push(incoming.subarray(start, start + 7))
      })
    }
    done()
  },
})
const session = http2.connect('http://127.0.0.1', { createConnection: () => wire })
try {
  const request = session.request({ ':path': '/wire', 'x-input': 'fixture' })
  let response
  let trailers
  const chunks = []
  request.on('response', headers => { response = headers })
  request.on('trailers', headers => { trailers = headers })
  request.on('data', chunk => chunks.push(chunk))
  const completed = once(request, 'end')
  request.end()
  await completed
  assert.equal(Buffer.concat(sent).subarray(0, 24).toString(), 'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n')
  assert.equal(response[':status'], 200)
  assert.equal(response['x-site'], 'www.example.com')
  assert.deepEqual(response['set-cookie'], ['id=1', 'lang=en'])
  assert.equal(response['x-hidden'], 'yes')
  assert.ok(response[http2.sensitiveHeaders].includes('x-hidden'))
  assert.equal(Buffer.concat(chunks).toString(), 'abc')
  assert.equal(trailers['x-site'], 'www.example.com')
  assert.equal(trailers['x-done'], 'ok')
} finally {
  session.destroy()
}
'ok'
