import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkDestination, checkHistory, checkRaw, checkReturned, checkSelection, compareFiles } from '../replay.mjs'

const plan = [{ id: 'behavior/read', category: 'behavior', modules: ['node:fs'] }]
const metadata = { generatedAt: '2026-12-01T00:00:00.000Z', referenceVersion: 'v24.24.0',
  targetVersion: '1', platform: 'android', arch: 'arm64-v8a', sdk: 35, selection: null }
const full = { schemaVersion: 1, metadata, modules: {}, apis: {}, tests: plan }
const subset = { ...full, metadata: { ...metadata, selection: ['node:fs'] } }

// 同一版本的历史基准可以复算，必须核对角色、生成时间和测试数量。
test('replayChecksAllBaselineRoles', () => {
  const gap = { ...full, metadata: { ...metadata, generatedAt: '2026-11-29T00:00:00.000Z' } }
  const history = { ...full, metadata: { ...metadata, generatedAt: '2026-11-30T00:00:00.000Z' } }
  const current = { ...full, baseline: history.metadata, gapBaseline: { ...gap.metadata, tests: 1 } }
  const published = { metadata, auditBaseline: { ...history.metadata, tests: 1 } }
  checkSelection(current, plan, [history, gap, history])
  checkHistory(current, history, gap, history, published)
  assert.throws(() => checkHistory(current, gap, gap, history, published), /回归基准/)
  assert.throws(() => checkHistory(current, history, history, history, published), /缺口基准/)
  assert.throws(() => checkHistory(current, history, gap, gap, published), /审核基准/)
  assert.throws(() => checkHistory(current, history, { ...gap, tests: [] }, history, published), /缺口基准/)
})

// 子集必须与全部归档筛选词匹配，不能用全量历史分母或重复的用例 ID。
test('replayEnforcesArchivedSelection', () => {
  checkSelection(subset, plan, [])
  assert.throws(() => checkSelection(subset, plan, [full]), /full baseline/)
  assert.throws(() => checkSelection(full, plan, [subset]), /full baseline/)
  assert.throws(() => checkSelection(subset, [...plan, { id: 'other' }], []), /筛选子集/)
  assert.throws(() => checkSelection(subset, [{ id: 'other' }], []), /Unknown --only/)
  assert.throws(() => checkSelection(full, [...plan, ...plan], []), /重复/)
})

// 保留真实失败记录。旧版本、缺行、重行或只有同名结果不能被当成本轮通过。
test('replayRejectsUnmatchedRawRecords', () => {
  const target = { runtimeVersion: '1', platform: 'android', sdk: 35 }
  const row = { id: plan[0].id, status: 'fail', ...target }
  assert.deepEqual(checkRaw(plan, [row], target, 'android'), [row])
  assert.throws(() => checkRaw(plan, [], target, 'android'), /数量/)
  assert.throws(() => checkRaw(plan, [row, row], target, 'android'), /重复/)
  for (const change of [{ status: 'PASS' }, { id: 'other' }, { sdk: 36 }, { runtimeVersion: '2' }]) {
    assert.throws(() => checkRaw(plan, [{ ...row, ...change }], target, 'android'))
  }
})

// 返回对象证据按路径核对，清单或实测缺行均不可通过。明确记录成员不存在不等于漏测。
test('replayMatchesReturnedMembersAgainstBothRawPayloads', () => {
  const sample = { id: 'behavior/returned-files', apis: ['node:fs.Dir', 'node:fs.Dir.prototype.path'] }
  const [dir, path] = sample.apis
  sample.returnedObjects = sample.apis.map(id => ({ id }))
  const row = { id: sample.id, status: 'pass',
    value: JSON.stringify({ [path]: { kind: 'missing' }, [dir]: { kind: 'instance' } }) }
  checkReturned([sample], [row], [row])
  const omitted = { ...row, value: JSON.stringify({ [dir]: { kind: 'instance' } }) }
  assert.throws(() => checkReturned([sample], [row], [omitted]), /实测路径/)
  assert.throws(() => checkReturned([sample], [omitted], [row]), /实测路径/)
  assert.throws(() => checkReturned([{ ...sample, returnedObjects: [{ id: dir }] }], [row], [row]), /返回对象路径/)
  assert.throws(() => checkReturned([{ ...sample, returnedObjects: [{ id: dir }, { id: dir }] }], [row], [row]), /重复/)
  assert.throws(() => checkReturned([sample, { ...sample, id: 'other' }], [row], [row]), /跨组重复/)
  checkReturned([], [], [])
})

// 仅以输出副本做逐字节核验，目录别名也不能覆盖归档；缺失文件和实际不一致分别报告。
test('replaySeparatesArchivesAndReportsByteDifferences', async t => {
  const root = await mkdtemp(join(tmpdir(), 'replay-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const output = join(root, 'output')
  await mkdir(source)
  await mkdir(output)
  await symlink(source, join(root, 'alias'), 'dir')
  await assert.rejects(checkDestination(source, source), /独立/)
  await assert.rejects(checkDestination(source, join(root, 'alias', 'inside')), /独立/)
  await checkDestination(source, output)
  const names = ['same', 'changed', 'old-format-missing']
  for (const file of names) await writeFile(join(output, file), 'line\n')
  await writeFile(join(source, 'same'), 'line\n')
  await writeFile(join(source, 'changed'), 'line\r\n')
  await assert.rejects(checkDestination(source, output), /为空/)
  const files = await compareFiles(source, output, names)
  assert.deepEqual(files.map(item => item.status), ['MATCH', 'DIFFERENT', 'MISSING'])
})
