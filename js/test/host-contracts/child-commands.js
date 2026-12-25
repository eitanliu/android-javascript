const assert = require('node:assert/strict')
const { exec, execFile, spawn } = require('node:child_process')
const { once } = require('node:events')
const { promisify } = require('node:util')

const bytes = Buffer.alloc(256 * 1024 + 17)
for (let i = 0; i < bytes.length; i++) bytes[i] = i & 255
const child = spawn('cat', [], { env: {} })
const events = []
const chunks = []
assert.equal(typeof child.pid, 'number')
child.on('spawn', () => events.push('spawn'))
child.stdout.on('data', chunk => chunks.push(chunk))
child.stdout.on('end', () => events.push('end'))
child.on('exit', () => events.push('exit'))
const closed = once(child, 'close')
child.stdin.end(bytes)
assert.deepEqual(await closed, [0, null])
assert.equal(events[0], 'spawn')
assert.deepEqual(events.slice(1).sort(), ['end', 'exit'])
assert.equal(child.exitCode, 0)
assert.equal(child.kill(), false)
assert.ok(Buffer.concat(chunks).equals(bytes))

const command = promisify(exec)('printf done', { env: {} })
assert.equal(typeof command.child.pid, 'number')
assert.deepEqual(await command, { stdout: 'done', stderr: '' })
const run = promisify(execFile)
await assert.rejects(run('sh', ['-c', 'printf out; printf err >&2; exit 3'], { env: {} }), {
  code: 3, stdout: 'out', stderr: 'err',
})
await assert.rejects(run('sh', ['-c', 'printf done'], { env: {}, maxBuffer: 2 }), {
  code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout: 'do',
})
const slow = spawn('sleep', ['5'], { stdio: 'ignore', env: {} })
const exited = once(slow, 'close')
await once(slow, 'spawn')
assert.equal(slow.kill(0), true)
assert.equal(slow.kill('SIGKILL'), true)
assert.deepEqual(await exited, [null, 'SIGKILL'])
assert.equal(slow.killed, true)
'ok'
