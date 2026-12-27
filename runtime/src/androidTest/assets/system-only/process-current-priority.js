// Android 服务先核实应用身份。原生入口只允许未提权的独立 POSIX 测试进程。
const assert = require('node:assert/strict')
const os = require('node:os')
if (process.platform !== 'android' && (!process.getuid?.() || process.getuid() !== process.geteuid?.())) {
  throw Object.assign(new Error('Expected matching non-root credentials'), { code: 'ERR_TEST_SKIP' })
}
const before = os.getPriority()
assert.ok(Number.isInteger(before) && before >= -20 && before <= 19)
assert.equal(os.setPriority(before), undefined)
assert.equal(os.getPriority(), before)
return 'ok'
