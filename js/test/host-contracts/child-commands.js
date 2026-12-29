const assert = require('node:assert/strict')
const { exec, execFile, spawn, execSync, execFileSync, spawnSync } = require('node:child_process')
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

// 在管道仍有数据时先排入定时器再恢复读取，resume 与 data 都应早于该定时器。
const paused = spawn('cat', [], { env: {} })
const pausedClose = once(paused, 'close')
const trace = []
paused.stdout.on('data', part => trace.push(part.toString()))
paused.stdout.pause()
paused.stdout.read(0)
paused.stdin.write('buffered')
while (!paused.stdout.readableLength) await new Promise(resolve => setTimeout(resolve, 2))
paused.stdout.once('resume', () => trace.push('resume'))
const tick = new Promise(resolve => setTimeout(() => { trace.push('tick'); resolve() }, 0))
paused.stdout.resume()
await tick
paused.stdin.end()
await pausedClose
assert.deepEqual(trace, ['resume', 'buffered', 'tick'])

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

// 同步形式在可转换的调用点交付普通值，标准流和退出状态与真实命令一致。
const cat = spawnSync('cat', { input: bytes, env: {} })
assert.equal(cat.status, 0)
assert.equal(cat.signal, null)
assert.ok(cat.pid > 0)
assert.equal(cat.error, undefined)
assert.equal(cat.output[0], null)
assert.equal(cat.output[1], cat.stdout)
assert.equal(cat.output[2], cat.stderr)
assert.ok(cat.stdout.equals(bytes))
assert.equal(cat.stderr.length, 0)
assert.equal(execFileSync('cat', [], { input: '中文', env: {}, encoding: 'utf8' }), '中文')
assert.equal(execSync('printf done', { env: {} }).toString(), 'done')
assert.equal(execSync('printf done', { env: {}, stdio: 'ignore' }), null)
const result = spawnSync('sh', ['-c', 'printf out; printf err >&2; exit 3'], { env: {}, encoding: 'utf8' })
assert.deepEqual(result.output, [null, 'out', 'err'])
assert.equal(result.status, 3)
assert.equal(result.signal, null)
assert.throws(() => execFileSync('sh', ['-c', 'printf out; printf err >&2; exit 3'], {
  env: {}, stdio: 'pipe', encoding: 'utf8',
}), {
  status: 3, signal: null, stdout: 'out', stderr: 'err', output: [null, 'out', 'err'],
  message: 'Command failed: sh -c printf out; printf err >&2; exit 3\nerr',
})
const over = spawnSync('sh', ['-c', 'printf done'], { env: {}, maxBuffer: 2 })
assert.equal(over.error.code, 'ENOBUFS')
assert.equal(over.stdout.toString(), 'done')
const expired = spawnSync('sleep', ['5'], { timeout: 100, env: {} })
assert.equal(expired.error.code, 'ETIMEDOUT')
assert.equal(expired.status, null)
assert.equal(expired.signal, 'SIGTERM')
assert.throws(() => spawnSync('cat', { input: 3, env: {} }), { code: 'ERR_INVALID_ARG_TYPE' })

// 同步回调先登记到对象，再由调度器竞争超时。两条命令都要拿到普通值，非零退出在回调内捕获。
const tasks = []
function register(run) {
  tasks.push({ run })
}
register(() => {
  const { stdout, status } = spawnSync('cat', { input: 'job', env: {}, encoding: 'utf8' })
  return [stdout, status]
})
register(() => {
  try {
    execFileSync('sh', ['-c', 'printf out; printf err >&2; exit 3'], { stdio: 'pipe', env: {}, encoding: 'utf8' })
  } catch (error) {
    return [error.status, error.stdout, error.stderr]
  }
})
const completed = []
for (const task of tasks) completed.push(await Promise.race([task.run(), new Promise(() => {})]))
assert.deepEqual(completed, [['job', 0], [3, 'out', 'err']])
'ok'
