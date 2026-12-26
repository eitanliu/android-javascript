import assert from 'node:assert/strict'
import test from 'node:test'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'

// 相同源码分别使用真实文件入口和 -e，对比自有键与首次创建的 ESM 命名空间，不更改既有基线。
test('processEntryAndWarningKeysFollowNativeStartup', async () => {
  const cases = []
  const expected = []
  for (const referenceEntry of ['commonjs', 'module', 'eval']) {
    for (const referenceWarnings of ['default', 'silent']) {
      const id = referenceEntry + '-' + referenceWarnings
      cases.push({
        id, filename: id + '.js', referenceEntry, referenceWarnings,
        source: `
          const namespace = await import('node:process')
          const flags = key => [Object.hasOwn(process, key), Object.hasOwn(namespace, key)]
          return [flags('mainModule'), flags('noProcessWarnings'), typeof process.mainModule]
        `,
      })
      const main = referenceEntry === 'commonjs'
      const quiet = referenceWarnings === 'silent'
      expected.push([[main, main], [quiet, quiet], main ? 'object' : 'undefined'])
    }
  }
  const results = await executeSuite(new NodeReferenceAdapter(), cases)
  for (const [index, row] of results.entries()) {
    assert.equal(row.status, 'pass', row.error?.message)
    assert.deepEqual(JSON.parse(row.value), expected[index], row.id)
  }
})
