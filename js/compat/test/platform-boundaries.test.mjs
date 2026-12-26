import assert from 'node:assert/strict'
import test from 'node:test'
import { engineBoundaryCases } from '../engine-boundaries.mjs'
import { platformBoundaryCases } from '../platform-boundaries.mjs'
import { promiseBoundaryCases } from '../promise-boundaries.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite, validateCases } from '../protocol.mjs'

// 边界观察只记录当前平台与启动条件，不允许给普通调用清单增加通过路径。
test('boundaryPlanSeparatesEveryObservedPath', () => {
  const cases = [...engineBoundaryCases(), ...platformBoundaryCases(), ...promiseBoundaryCases()]
  validateCases(cases)
  const ids = new Set()
  for (const item of cases) {
    assert.equal(item.category, 'boundary')
    assert.equal(item.apis.length, 1)
    assert.equal(item.verifiedApis, undefined)
    assert.ok(item.platformReason)
    assert.ok(!ids.has(item.apis[0]))
    ids.add(item.apis[0])
  }
})

// 在与默认反射相同的文件入口和警告参数下检查原生数据，不把信号编号或发行代号写死在测试里。
test('platformBoundaryMatchesReferenceLaunch', async () => {
  const cases = platformBoundaryCases()
  const results = await executeSuite(new NodeReferenceAdapter(), cases)
  const observed = new Map()
  for (const row of results) {
    assert.equal(row.status, 'pass', row.error?.message)
    assert.equal(row.stdout, '')
    assert.equal(row.stderr, '')
    observed.set(row.id, JSON.parse(row.value))
  }
  assert.deepEqual(observed.get('boundary/constants.SIGINFO'), observed.get('boundary/os.constants.signals.SIGINFO'))
  assert.deepEqual(observed.get('boundary/constants.OPENSSL_VERSION_NUMBER'),
    observed.get('boundary/crypto.constants.OPENSSL_VERSION_NUMBER'))
  assert.deepEqual(observed.get('boundary/process.noProcessWarnings'), { available: true, enabled: true })
  assert.deepEqual(observed.get('boundary/process.mainModule'), { available: true, kind: 'object' })
  for (const name of ['lts', 'sourceUrl', 'headersUrl']) {
    assert.deepEqual(observed.get('boundary/process.release.' + name), {
      available: process.release[name] !== undefined, release: process.release.name,
    })
  }
})
