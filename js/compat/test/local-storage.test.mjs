import assert from 'node:assert/strict'
import test from 'node:test'
import { localStorageCases, localStorageFileFlag, localStorageStages } from '../local-storage-cases.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite, webStorageFlag } from '../protocol.mjs'

const [fixture] = localStorageCases()

// 四次独立启动共用本用例的文件。新建的用例从空目录开始，sessionStorage 每次重新创建。
test('localStoragePersistsOnlyInsideOneFixture', async () => {
  const stages = localStorageStages(fixture)
  assert.deepEqual(stages.map(item => item.args), [['0'], ['1'], ['2'], ['3']])
  assert.ok(stages.every(item => item.source === fixture.source && item.id === fixture.id))
  assert.equal(fixture.args, undefined)
  const previous = {
    ...fixture,
    source: `
      const assert = require('node:assert/strict')
      const stage = Number(process.argv[2])
      assert.equal(localStorage.length, stage)
      localStorage.setItem(String(stage), 'previous')
      assert.ok(require('node:fs').existsSync('local-storage.db'))
      return 'ok'
    `,
  }
  const [prior] = await executeSuite(new NodeReferenceAdapter(), [previous])
  assert.equal(prior.status, 'pass', prior.error?.message)
  const [row] = await executeSuite(new NodeReferenceAdapter(), [fixture])
  assert.equal(row.status, 'pass', row.error?.message)
  assert.equal(row.value, 'ok')
  assert.equal(row.stdout, '')
  assert.equal(row.stderr, '')
  assert.equal(row.exitCode, 0)
})

// 只识别已登记的持久化模式、用例和相对文件参数，不接受外部指定的文件名。
test('localStorageUsesAnExactCaseAndPrivatePath', async () => {
  const alternate = '--localstorage-file=another.db'
  assert.throws(() => localStorageStages({ ...fixture, id: 'other' }), /Invalid persistent Web Storage/)
  assert.throws(() => localStorageStages({ ...fixture, flags: [webStorageFlag, alternate] }), /Invalid persistent Web Storage/)
  assert.throws(() => localStorageStages({ ...fixture, flags: [localStorageFileFlag] }), /Invalid persistent Web Storage/)
  const ordinary = {
    id: 'ordinary', filename: 'ordinary.cjs', flags: [webStorageFlag, localStorageFileFlag, alternate],
    source: "return process.execArgv.filter(arg => arg.startsWith('--localstorage-file'))",
  }
  assert.equal(localStorageStages(ordinary), null)
  const [row] = await executeSuite(new NodeReferenceAdapter(), [ordinary])
  assert.equal(row.status, 'pass')
  assert.deepEqual(JSON.parse(row.value), [])
})

// 不允许上阶段的成功结果掩盖提前退出或错误。各阶段的异常和两条输出流都要传给调用者。
test('localStorageSurfacesIntermediateFailures', async () => {
  const cases = [
    ["throw Error('failed before re-open')", 'failed before re-open'],
    ['process.exit(0)', 'No result before exit'],
    ["process.stdout.write('unexpected')", 'Unexpected Web Storage output'],
    ["process.stderr.write('warning')", 'Unexpected Web Storage output'],
    ["return 'premature'", 'Unexpected Web Storage output'],
  ]
  const adapter = new NodeReferenceAdapter()
  await adapter.initialize()
  try {
    for (const [action, message] of cases) {
      const source = "if (process.argv[2] === '1') { " + action + " } return 'ok'"
      const row = await adapter.execute({ ...fixture, source })
      assert.equal(row.status, 'fail')
      assert.ok(row.error.message.includes('Web Storage stage 1: ' + message), row.error.message)
      if (action.includes('stdout')) assert.equal(row.stdout, 'unexpected')
      if (action.includes('stderr')) assert.equal(row.stderr, 'warning')
    }
  } finally {
    await adapter.dispose()
  }
})
