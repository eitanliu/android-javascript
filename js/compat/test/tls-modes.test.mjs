import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'
import { tlsModeCases } from '../tls-modes.mjs'

// 临时证书只用于本次回环连接。结果仅包含版本和成功标记，不记录导出数据、摘要或证书。
test('tlsAgentMatchesLoopbackPeer', async () => {
  const cases = tlsModeCases()
  const rows = await executeSuite(new NodeReferenceAdapter(), cases)
  assert.equal(rows.length, 4)
  for (const [index, version] of ['TLSv1.2', 'TLSv1.3'].entries()) {
    const row = rows[index]
    assert.equal(row.status, 'pass')
    assert.ok(row.value === JSON.stringify({ version, authorized: true, matched: true }))
    assert.ok(row.stdout === '' && row.stderr === '')
    assert.deepEqual(cases[index].verificationTypes, {
      'node:https.Agent.prototype.createConnection': 'call',
      'node:tls.TLSSocket.prototype.exportKeyingMaterial': 'call',
    })
    const state = rows[index + 2]
    assert.equal(state.status, 'pass', state.error?.message)
    assert.equal(state.stdout, '')
    assert.equal(state.stderr, '')
    assert.deepEqual(JSON.parse(state.value), { version, client: ['Buffer', 'Buffer'], peer: ['Buffer', 'Buffer'] })
    assert.equal(cases[index + 2].verifiedApis, undefined)
    assert.ok(cases[index + 2].platformReason)
  }
})
