const assert = require('node:assert/strict')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')
const { samples, check } = require('./audit/fetch-encoding.cjs')

// 只模拟宿主响应头和分块读取。使用打包后的 fetch 和流适配器解压，与设备用例共用字节和断言。
test('fetchDecodesStreamedContent', async t => {
  const responses = samples()
  const pending = new Map()
  const run = await sandbox({}, {}, {
    fetchTransport(method, args, id) {
      if (method === 'fetchStream') {
        const [url] = args
        const { encoding, bytes, split } = responses[new URL(url).pathname.slice(1)]
        const chunks = split ? [bytes.subarray(0, split), bytes.subarray(split)] : [bytes]
        pending.set(id, chunks)
        const length = String(bytes.length)
        return {
          url, stream: id, status: 200,
          headers: [
            ['content-encoding', encoding], ['content-length', length],
            ['x-original-encoding', encoding], ['x-original-length', length],
          ],
        }
      }
      const [stream] = args
      if (method === 'fetchRead') {
        const next = pending.get(stream).shift()
        if (next) return next.toString('base64')
      } else assert.equal(method, 'fetchClose')
      pending.delete(stream)
      return null
    },
  })
  t.after(run.close)
  for (const name of ['gzip', 'raw', 'stacked', 'stream', 'invalid']) {
    const script = 'const zlib = require("node:zlib"); return (' + check.toString() +
      ')("http://offline.invalid", ' + JSON.stringify(name) + ', () => {})'
    assert.equal(await run(script, true), 'ok', name)
    assert.equal(pending.size, 0, name)
  }
})
