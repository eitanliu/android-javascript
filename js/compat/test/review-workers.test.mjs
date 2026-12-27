import assert from 'node:assert/strict'
import test from 'node:test'
import { differentialCases } from '../differential.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { processModeCases } from '../process-modes.mjs'
import { executeSuite, validateCases } from '../protocol.mjs'
import { mergeReflection, reflectionCases } from '../reflect.mjs'
import { attachWorkerEvidence, workerReviewCases } from '../review-workers.mjs'

// 已执行过的消息、路由和 Worker 标准流测试只补充路径。专用授权脚本不得与普通会话混同。
test('workerEvidenceRetainsOriginalInputs', async () => {
  const original = await differentialCases()
  const reviewed = attachWorkerEvidence(original)
  assert.deepEqual(reviewed.map(row => row.id), original.map(row => row.id))
  for (const [index, row] of reviewed.entries()) {
    assert.equal(row.source, original[index].source)
    assert.equal(row.mode, original[index].mode)
  }
  const cases = [...reviewed, ...workerReviewCases(), ...processModeCases()]
  validateCases(cases)
  const byId = new Map(cases.map(row => [row.id, row]))
  const port = byId.get('behavior/review-workers-ports')
  assert.equal(port.verificationTypes['node:worker_threads.MessagePort'], 'error')
  assert.equal(port.verificationTypes['node:worker_threads.MessagePort.prototype.onmessageerror'], 'setter')
  const detached = byId.get('behavior/review-workers-events-ClusterWorker')
  const spawned = byId.get('behavior/process-child-spawn')
  for (const name of ['kill', 'destroy']) {
    const key = 'node:cluster.Worker.prototype.' + name
    assert.equal(detached.verificationTypes[key], 'error')
    assert.equal(spawned.verificationTypes[key], 'call')
  }
  for (const [id, action] of [
    ['process-child-spawn', 'spawnSync'],
    ['process-promisified-exec', 'execSync'],
    ['process-promisified-exec-file', 'execFileSync'],
  ]) {
    const row = byId.get('behavior/' + id)
    assert.equal(row.verificationTypes['node:child_process.' + action], 'call')
    assert.equal(row.mode, 'script-command')
    assert.deepEqual(row.fixtures.map(file => file.path), ['process-probe.cjs'])
  }
  const worker = byId.get('behavior/review-workers-events-Worker')
  assert.equal(worker.verifiedBranches['node:worker_threads.Worker.prototype.resourceLimits'], 'after-exit')
})

// 每个已登记路径必须属于锁定版 Node 的真实导出。新增的独立进程只使用本地消息和空命令对象。
test('workerReviewMatchesRuntimeExports', async () => {
  const original = await differentialCases()
  const linked = attachWorkerEvidence(original).filter((row, index) => row !== original[index])
  const cases = workerReviewCases()
  const probes = reflectionCases(['node:worker_threads', 'node:child_process', 'node:cluster'])
  const results = await executeSuite(new NodeReferenceAdapter(), [...probes, ...cases])
  const reference = mergeReflection(results)
  assert.deepEqual(reference.errors, [])
  for (const row of [...linked, ...cases]) {
    for (const key of row.verifiedApis) assert.ok(Object.hasOwn(reference.apis, key), key)
  }
  for (const row of results.slice(probes.length)) {
    assert.equal(row.status, 'pass', row.id + ' ' + row.error?.message)
    assert.equal(row.value, 'ok')
    assert.equal(row.stdout, '')
    assert.equal(row.stderr, '')
  }
})
