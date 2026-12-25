const assert = require('node:assert/strict')
const child = require('node:child_process')
const { promisify } = require('node:util')
assert.equal(child, require('child_process'))
assert.equal((await import('node:child_process')).spawn, child.spawn)
const denied = resource => ({
  name: 'Error', code: 'ERR_ACCESS_DENIED', permission: 'ChildProcess', resource,
  message: 'Access to this API has been restricted. Use --allow-child-process to manage permissions.',
})
const shell = process.platform === 'android' ? '/system/bin/sh' : '/bin/sh'
const command = 'missing-example-program'
for (const fn of [child.spawn, child.spawnSync, child.execFile, child.execFileSync]) {
  assert.throws(() => fn(command, ['example']), denied(command))
  assert.throws(() => fn(command, { shell: true }), denied(shell))
  assert.throws(() => fn(command, [], { shell: '/another/shell' }), denied('/another/shell'))
  assert.throws(() => fn(null), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => fn(''), { name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE' })
  assert.throws(() => fn(command, ['null\0byte']), { code: 'ERR_INVALID_ARG_VALUE' })
}
for (const fn of [child.exec, child.execSync]) {
  assert.throws(() => fn(command), denied(shell))
  assert.throws(() => fn(command, { shell: '/another/shell' }), denied('/another/shell'))
  assert.throws(() => fn('x\0y'), { code: 'ERR_INVALID_ARG_VALUE' })
}
assert.throws(() => child.spawn(command, { timeout: -1 }), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => child.spawn(command, { signal: {} }), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => child.spawn(command, { cwd: false }), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => child.execFile(command, [], {}, 1), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => child.fork('./worker.cjs'), denied(process.execPath))
assert.throws(() => child.fork('./worker.cjs', { execPath: '/custom' }), denied('/custom'))
assert.throws(() => child.fork('./worker.cjs', { stdio: ['pipe', 'pipe', 'pipe'] }), { code: 'ERR_CHILD_PROCESS_IPC_REQUIRED' })
assert.throws(() => promisify(child.exec)(command), denied(shell))
assert.throws(() => promisify(child.execFile)(command), denied(command))
const instance = new child.ChildProcess()
assert.throws(() => instance.spawn({ file: command, args: [command] }), denied(command))
assert.equal(instance.pid, undefined)
assert.equal(instance.connected, false)
assert.equal(instance.kill(), false)
'ok'
