const assert = require('node:assert/strict')
const fs = require('node:fs')
const { once } = require('node:events')
const { createServer, ServerResponse } = require('node:http')
const { connect } = require('node:net')
const { gzipSync, gunzipSync } = require('node:zlib')

// writeHead 直接写出的原始头不会进入 getHeaders。先 setHeader 时覆盖旧值并保留重复字段。
const invalid = new ServerResponse({ method: 'GET' })
assert.throws(() => invalid.writeHead(200, ['odd']), { code: 'ERR_INVALID_ARG_VALUE' })
const staged = new ServerResponse({ method: 'GET' })
staged.setHeader('x-test', 'old')
staged.writeHead(200, ['X-Test', 'a', 'x-test', 'b'])
assert.deepEqual(staged.getHeader('x-test'), ['a', 'b'])

const folder = fs.mkdtempSync('response-')
const file = folder + '/headers.sock'
const script = 'console.log("你好")'
const body = gzipSync(script)
const server = createServer((req, res) => {
  res.writeHead(200, [
    'Content-Type', 'text/javascript', 'Content-Encoding', 'gzip', 'Content-Length', body.length,
    'Set-Cookie', 'a=1', 'Set-Cookie', 'b=2', 'Connection', 'close',
  ])
  assert.equal(res.getHeader('content-type'), undefined)
  res.end(body)
})
try {
  server.listen(file)
  await once(server, 'listening')
  const client = connect(file)
  client.write('GET /app.js HTTP/1.1\r\nHost: localhost\r\n\r\n')
  const chunks = []
  for await (const chunk of client) chunks.push(chunk)
  const response = Buffer.concat(chunks)
  const split = response.indexOf('\r\n\r\n')
  const headers = response.subarray(0, split).toString('latin1')
  assert.match(headers, /content-type: text\/javascript/i)
  assert.match(headers, /content-encoding: gzip/i)
  assert.match(headers, /set-cookie: a=1\r\nset-cookie: b=2/i)
  assert.equal(gunzipSync(response.subarray(split + 4)).toString(), script)
} finally {
  await new Promise(resolve => server.close(resolve))
  fs.rmSync(folder, { recursive: true, force: true })
}
'ok'
