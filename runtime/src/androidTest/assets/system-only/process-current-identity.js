// 仅在独占测试进程或测试 APK 中运行。四个入口只接受刚读取的自身标识，不读取外部参数。
const assert = require('node:assert/strict')
const process = require('node:process')
if (typeof process.getuid !== 'function' || typeof process.getgid !== 'function') {
  throw Object.assign(new Error('POSIX credentials unavailable'), { code: 'ERR_TEST_SKIP' })
}
const uid = process.getuid()
const gid = process.getgid()
const valid = id => Number.isInteger(id) && id > 0 && id < 0xffffffff
if (!valid(uid) || !valid(gid) || uid !== process.geteuid() || gid !== process.getegid()) {
  throw Object.assign(new Error('Expected matching non-root credentials'), { code: 'ERR_TEST_SKIP' })
}
const groups = process.getgroups()
function unchanged() {
  assert.ok(process.getuid() === uid && process.geteuid() === uid)
  assert.ok(process.getgid() === gid && process.getegid() === gid)
  const current = process.getgroups()
  assert.ok(groups.length === current.length && groups.every((value, index) => value === current[index]))
}
unchanged()
assert.equal(process.setuid(process.getuid()), undefined)
unchanged()
assert.equal(process.seteuid(process.geteuid()), undefined)
unchanged()
assert.equal(process.setgid(process.getgid()), undefined)
unchanged()
assert.equal(process.setegid(process.getegid()), undefined)
unchanged()
return 'ok'
