import assert from 'node:assert/strict'
import { test } from 'node:test'
import { httpUpgradeCases } from '../http-upgrade-modes.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'

// 403 也触发 connect。未注册对应事件的请求必须关闭连接，不移交给调用者。
test('httpSwitchesReturnOriginalSocketOrReleaseIt', async () => {
  const rows = await executeSuite(new NodeReferenceAdapter(), httpUpgradeCases())
  assert.equal(rows.length, 6)
  for (const row of rows) {
    assert.equal(row.status, 'pass', row.id + ' ' + (row.error?.message ?? row.stderr))
    assert.equal(row.stdout, '')
    assert.equal(row.stderr, '')
    const mode = row.id.slice('integration/http-switch-'.length)
    const connect = mode.startsWith('connect')
    const transferred = !mode.endsWith('ignored')
    assert.deepEqual(JSON.parse(row.value), {
      mode, status: !connect ? 101 : mode === 'connect-refused' ? 403 : 200,
      trace: transferred ? ['removed', connect ? 'connect' : 'upgrade'] : [],
      transferred,
    })
  }
})
