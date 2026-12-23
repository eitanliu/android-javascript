const assert = require('node:assert/strict')
const os = require('node:os')
const { cpuUsage: usage, resourceUsage, threadCpuUsage } = require('node:process')
assert.equal(process.getuid(), os.userInfo().uid)
assert.equal(process.getgid(), os.userInfo().gid)
assert.ok(Number.isInteger(process.geteuid()))
const groups = process.getgroups()
assert.ok(groups.includes(process.getegid()))
groups.length = 0
assert.ok(process.getgroups().length > 0)
const first = usage()
const thread = threadCpuUsage()
const stats = resourceUsage()
const { memoryUsage } = process
const { rss } = memoryUsage
const memory = memoryUsage()
assert.ok(Number.isSafeInteger(memory.rss) && memory.rss > 0)
assert.ok(memory.heapTotal >= memory.heapUsed && memory.heapUsed > 0)
assert.ok(rss() > 0)
assert.ok(process.memoryUsage.rss() > 0)
const { report } = process
const { excludeNetwork, excludeEnv } = report
let sample
try {
  report.excludeNetwork = true
  report.excludeEnv = true
  sample = report.getReport()
} finally {
  Object.assign(report, { excludeEnv, excludeNetwork })
}
assert.ok(sample.resourceUsage.maxRss >= stats.maxRSS * 1024)
assert.ok(sample.resourceUsage.rss > 0)
assert.ok(sample.resourceUsage.userCpuSeconds >= first.user / 1e6)
assert.ok(sample.uvthreadResourceUsage.userCpuSeconds >= thread.user / 1e6)
assert.ok(sample.resourceUsage.pageFaults.IORequired >= 0)
assert.ok(sample.resourceUsage.fsActivity.reads >= 0)
assert.ok(stats.userCPUTime >= first.user)
assert.ok(stats.systemCPUTime >= first.system)
assert.ok(stats.maxRSS > 0)
for (const key of ['userCPUTime', 'systemCPUTime', 'maxRSS', 'sharedMemorySize', 'unsharedDataSize',
  'unsharedStackSize', 'minorPageFault', 'majorPageFault', 'swappedOut', 'fsRead', 'fsWrite',
  'ipcSent', 'ipcReceived', 'signalsCount', 'voluntaryContextSwitches', 'involuntaryContextSwitches']) {
  assert.ok(Number.isSafeInteger(stats[key]))
}
const delta = process.cpuUsage(first)
const threadDelta = process.threadCpuUsage(thread)
assert.ok(delta.user >= 0 && delta.system >= 0)
assert.ok(threadDelta.user >= 0 && threadDelta.system >= 0)
assert.ok(Number.isSafeInteger(process.availableMemory()))
try {
  usage({ user: -1, system: 0 })
  assert.fail('Negative CPU time accepted')
} catch (error) {
  assert.equal(error.code, 'ERR_INVALID_ARG_VALUE')
}
'ok'
