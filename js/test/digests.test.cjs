const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const sandbox = require('./sandbox.cjs')

// 由原生列表驱动检查，不能通过过滤交集来隐藏缺失的算法名。
test('allNativeDigestNames', async t => {
  const run = await sandbox()
  t.after(run.close)
  const names = crypto.getHashes().sort()
  assert.deepEqual(JSON.parse(await run("require('node:crypto').getHashes().sort()")), names)
  for (const message of ['', '摘要'.repeat(110), 'streaming']) {
    const outputs = JSON.parse(await run(`
      const c = require('node:crypto')
      const message = Buffer.from(${JSON.stringify(message)})
      c.getHashes().sort().map(name => {
        const hash = c.createHash(name).update(message.subarray(0, 2)).copy().update(message.subarray(2))
        let mac = null
        try { mac = c.createHmac(name, 'interop').update(message).digest('hex') } catch {}
        return [hash.digest('hex'), c.hash(name, message), mac]
      })
    `, true))
    for (const [index, name] of names.entries()) {
      const hash = crypto.hash(name, message)
      let mac = null
      try { mac = crypto.createHmac(name, 'interop').update(message).digest('hex') } catch {}
      assert.deepEqual(outputs[index], [hash, hash, mac], name)
    }
  }
})
