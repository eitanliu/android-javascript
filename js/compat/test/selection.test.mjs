import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runtimeVersion } from '../protocol.mjs'
import { selectionPlan, selectTests } from '../selection.mjs'

const device = { device: 'sample' }
const reference = { 'reference-only': true }

// 默认目录互不重叠，避免复测子集覆盖全量结果，或原生数据混入双端报告。
test('separateFullAndSelectedOutputs', () => {
  assert.equal(selectionPlan(device).destination, 'reports')
  assert.equal(selectionPlan({ ...device, only: 'official' }).destination, 'selected')
  assert.equal(selectionPlan(reference).destination, 'reference-run')
  assert.equal(selectionPlan({ ...reference, only: 'official' }).destination, 'reference-selected')
})

// 允许同一版本的完整基线，拒绝无法比较的原生模式、子集和错误文件。
test('compareOnlyCompleteReports', () => {
  const metadata = { referenceVersion: runtimeVersion, selection: null }
  const full = { schemaVersion: 1, modules: {}, apis: {}, tests: [], metadata }
  const subset = { ...full, metadata: { ...metadata, selection: ['official'] } }
  assert.equal(selectionPlan(device, full).destination, 'reports')
  assert.throws(() => selectionPlan(reference, full), /--device/)
  assert.throws(() => selectionPlan({ ...device, only: 'official' }, full), /full/)
  assert.throws(() => selectionPlan(device, subset), /full/)
  for (const invalid of [null, {}, { ...full, schemaVersion: 2 }, { ...full, apis: [] }]) {
    assert.throws(() => selectionPlan(device, invalid), /compatibility.json/)
  }
})

// 分类、模块、文件名、ID 可重叠命中。混用有效和错误的筛选词也应失败并列出遗漏。
test('requireEveryFilterToMatch', () => {
  const tests = [
    { id: 'one', category: 'official', modules: ['node:path'], filename: 'test-path.js' },
    { id: 'two', category: 'npm' },
    { id: 'three', category: 'platform' },
  ]
  const { filters } = selectionPlan({ only: ' two, official, node:path, test-path.js, one, one ' })
  assert.deepEqual(selectTests(tests, filters), tests.slice(0, 2))
  assert.deepEqual(selectTests(tests), tests)
  assert.throws(() => selectionPlan({ only: ' ,  ' }), /--only/)
  assert.throws(() => selectTests(tests, ['npm', 'typo', 'missing']), /typo, missing/)
})
