import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'
import { returnedObjectCases, returnObjectManifest, writeReturnedObjects } from '../return-objects.mjs'

// 报告器工厂返回的转换流单独取证。缺少的类型成员不能由其它流的同名操作填充。
test('reporterFactoriesTrackOnlyExercisedStreamMembers', async () => {
  const sample = returnedObjectCases().find(item => item.id === 'behavior/returned-reporters')
  assert.deepEqual(sample.verifiedApis, [])
  assert.equal(new Set(sample.apis).size, 140)
  const [result] = await executeSuite(new NodeReferenceAdapter(), [sample])
  assert.equal(result.status, 'pass', result.error?.message)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, '')
  const observations = JSON.parse(result.value)
  for (const [name, className] of [['spec', 'SpecReporter'], ['lcov', 'LcovReporter']]) {
    const owner = 'node:test/reporters.' + name
    assert.deepEqual(observations[owner], { kind: 'instance', className, exported: true, operation: 'factory' })
    const members = sample.returnedObjects.filter(item => item.owner === owner && item.member !== null)
    assert.equal(members.length, 69)
    for (const { id, member } of members) {
      const item = observations[id]
      if (member === 'asIndexedPairs' || member === 'writableAborted') {
        assert.deepEqual(item, { kind: 'missing', placement: 'missing' })
      } else {
        assert.ok(['method', 'getter', 'value'].includes(item.kind), id)
        assert.equal(item.operation, item.kind === 'method' ? 'call' : item.kind, id)
      }
    }
  }
})

// 通过工厂实际取得对象。默认模式不启用实验性文件迭代接口，设备缺席时不能产生双端通过。
test('returnedObjectsSeparateFactoryResultsAndSingleSidedEvidence', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'returned-objects-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const tests = returnedObjectCases()
  const rows = await executeSuite(new NodeReferenceAdapter(), tests)
  for (const [index, row] of rows.entries()) {
    assert.equal(row.status, 'pass', row.id + ' ' + (row.error?.message ?? row.stderr))
    assert.deepEqual(Object.keys(JSON.parse(row.value)).sort(), [...tests[index].apis].sort(), row.id)
  }
  assert.equal(new Set(returnObjectManifest.map(item => item.id)).size, returnObjectManifest.length)
  assert.equal(returnObjectManifest.some(item => /FileHandle\.prototype\.(pull|pullSync|writer)$/.test(item.id)), false)
  const report = await writeReturnedObjects(directory, { tests, referenceResults: rows, metadata: {} })
  assert.equal(report.summary.TARGET_UNAVAILABLE, returnObjectManifest.length)
  assert.equal(report.summary.PASS, 0)
  assert.equal(report.summary.operations, 0)
  const handle = report.rows.find(row => row.id === 'node:fs/promises.FileHandle')
  assert.equal(handle.reference.exported, false)
  assert.equal(handle.reference.className, 'FileHandle')
  assert.equal(handle.reference.operation, 'factory')
  assert.equal(handle.target, null)
  const find = name => report.rows.find(row => row.id === name)
  assert.equal(find('node:fs.StatFs').reference.className, 'StatFs')
  assert.equal(find('node:fs.StatsFs').reference.className, 'StatFs')
  assert.equal(find('node:fs.FSWatcher.prototype.close').reference.operation, 'call')
  assert.equal(find('node:test.TestsStream.prototype[Symbol.asyncIterator]').reference.operation, 'call')
  assert.equal(find('node:async_hooks.AsyncHook.prototype.executionAsyncId').reference.kind, 'missing')
  assert.equal(find('node:async_hooks.RunScope.prototype.dispose').reference.operation, 'call')
  for (const type of ['Http2Server', 'Http2SecureServer']) {
    const prefix = 'node:http2.' + type + '.prototype'
    const members = report.rows.filter(row => row.id.startsWith(prefix) && row.member !== 'connections')
    assert.ok(members.length > 0)
    for (const row of members) assert.ok(row.reference.operation, row.id)
    assert.equal(find(prefix + '.listen').reference.operation, 'call')
    assert.equal(find(prefix + '.connections').reference.kind, 'missing')
  }
  const secure = find('node:http2.Http2SecureServer.prototype.maxConnections')
  assert.equal(secure.mode, 'http2-limit-loopback')
  assert.equal(secure.reference.placement, 'own')
  assert.equal(secure.reference.operation, 'value')
  assert.equal(find('node:perf_hooks.PerformanceNodeTiming.prototype.uvMetricsInfo').reference.kind, 'getter')
  const data = JSON.parse(await readFile(join(directory, 'returned-objects.json'), 'utf8'))
  assert.deepEqual(data.summary, report.summary)
  assert.match(await readFile(join(directory, 'returned-objects.md'), 'utf8'), /fs\.promises\.open/)
})

// 跨授权模式复用对象时，多出一条未计划的工厂记录也必须在归档前查出。
test('secureLimitDoesNotRepeatTheFactory', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'returned-secure-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const sample = returnedObjectCases().find(item => item.id === 'behavior/returned-secure-limit')
  const result = { id: sample.id, status: 'pass', returnType: 'object', exitCode: 0 }
  const data = Object.fromEntries(sample.apis.map(id => {
    const field = id.endsWith('.maxConnections')
    return [id, {
      kind: field ? 'value' : 'method', placement: field ? 'own' : 'prototype',
      enumerable: true, writable: true, configurable: true,
    }]
  }))
  const report = await writeReturnedObjects(directory, {
    tests: [sample],
    referenceResults: [{ ...result, value: JSON.stringify(data) }],
    targetResults: [{ ...result, value: JSON.stringify({ ...data, 'node:http2.Http2SecureServer': { kind: 'instance' } }) }],
  })
  const [probe] = report.probes
  assert.equal(probe.reference.status, 'pass')
  assert.equal(probe.target.status, 'invalid')
  assert.match(probe.target.reason, /路径/)
})

// 本地管道的拒绝和恢复必须全部通过，才能把连接上限登记为实际取值。历史 connections 字段始终不存在。
test('returnedHttp2LimitUsesLocalPipe', async () => {
  const tests = returnedObjectCases().filter(test => test.id === 'behavior/returned-http2-limit')
  assert.equal(tests.length, 1)
  assert.equal(tests[0].mode, 'memory')
  const [result] = await executeSuite(new NodeReferenceAdapter(), tests)
  assert.equal(result.status, 'pass', result.error?.message)
  const rows = JSON.parse(result.value)
  const prefix = 'node:http2.Http2Server.prototype.'
  assert.equal(rows[prefix + 'maxConnections'].placement, 'own')
  assert.equal(rows[prefix + 'maxConnections'].operation, 'value')
  assert.equal(rows[prefix + 'getConnections'].operation, 'call')
  assert.equal(rows[prefix + 'connections'].kind, 'missing')
})

// 区分有效描述符、两端都没有成员、单侧失败、损坏记录与真正的调用。次序不影响按 ID 对齐。
test('returnedObjectsDoNotPromoteMissingOrMalformedDescriptors', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'returned-objects-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const tests = returnedObjectCases().filter(test => test.id.endsWith('timers') || test.id.endsWith('files'))
  const [files, timers] = tests
  const names = timers.apis.filter(key => key.includes('.prototype'))
  const method = { kind: 'method', placement: 'prototype', enumerable: false, writable: true, configurable: true }
  const absent = { kind: 'missing', placement: 'missing' }
  function result(id, data) {
    return { id, status: 'pass', returnType: 'object', exitCode: 0, value: JSON.stringify(data) }
  }
  const valid = { [names[0]]: { ...method, operation: 'call' }, [names[1]]: absent, [names[2]]: method,
    [names[3]]: method, [names[4]]: method, [names[5]]: method }
  const malformed = { ...valid, [names[2]]: {}, [names[3]]: { ...method, operation: 'getter' },
    [names[4]]: { ...method, placement: 'inherited' } }
  const report = await writeReturnedObjects(directory, {
    tests, referenceResults: [result(files.id, {}), result(timers.id, valid)],
    targetResults: [result(timers.id, malformed), { ...result(files.id, valid), status: 'fail' }],
  })
  const get = i => report.rows.find(row => row.id === names[i])
  assert.equal(get(0).operation, 'call')
  assert.equal(get(1).status, 'UNOBSERVED')
  assert.equal(get(2).status, 'TARGET_UNAVAILABLE')
  assert.equal(get(3).status, 'TARGET_UNAVAILABLE')
  assert.deepEqual(get(4).differences, ['placement'])
  assert.equal(get(5).status, 'PASS')
  assert.equal(get(5).operation, null)
  assert.equal(report.summary.operations, 1)
  assert.equal(report.summary.PASS, 2)
})
