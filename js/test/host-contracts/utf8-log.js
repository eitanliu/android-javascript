const assert = require('node:assert/strict')
const fs = require('node:fs')
const { once } = require('node:events')
assert.throws(() => new fs.Utf8Stream(), { code: 'ERR_INVALID_ARG_TYPE' })
const output = new fs.Utf8Stream({
  dest: 'logs/a.log', mkdir: true, minLength: 40, mode: 0o600, fsync: true,
})
const changes = []
output.on('write', bytes => changes.push(bytes))
output.on('finish', () => changes.push('finish'))
output.on('close', () => changes.push('close'))
const first = once(output, 'ready')
assert.equal(output.write('中文'), true)
assert.throws(() => output.write(Buffer.from('x')), { code: 'ERR_INVALID_ARG_TYPE' })
await first
assert.equal(output.file, 'logs/a.log')
assert.ok(output.fd >= 0)
await new Promise((resolve, reject) => output.flush(error => error ? reject(error) : resolve()))
assert.equal(await fs.promises.readFile('logs/a.log', 'utf8'), '中文')
const second = once(output, 'ready')
output.reopen('logs/b.log')
await second
output.write('x')
output.write('y')
const close = once(output, 'close')
output.end()
await close
assert.equal(await fs.promises.readFile('logs/b.log', 'utf8'), 'xy')
assert.deepStrictEqual(changes.filter(value => value !== 0), [6, 2, 'finish', 'close'])
const binary = new fs.Utf8Stream({ fd: 'binary', contentMode: 'buffer' })
const done = once(binary, 'close')
binary.write(Buffer.from([1, 0, 255]))
binary.end()
await done
assert.deepStrictEqual(await fs.promises.readFile('binary'), Buffer.from([1, 0, 255]))
'ok'
