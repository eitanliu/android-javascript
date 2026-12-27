import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ecosystemCases } from '../ecosystem.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { processModeCases } from '../process-modes.mjs'
import { executeSuite, validateCases } from '../protocol.mjs'
import { webSocketModeCases } from '../websocket-modes.mjs'

// 不把导入成功计成场景通过，也不把包的自有测试套件标成已经运行。
test('lockedPackagesHaveSeparateImportBasicAndScenarioChecks', async () => {
  const cases = await ecosystemCases()
  validateCases(cases)
  const packages = cases.filter(item => item.category === 'npm')
  assert.equal(packages.length, 12)
  for (const name of ['ms', 'semver', 'dayjs', 'lodash-es']) {
    const checks = packages.filter(item => item.packageName === name)
    assert.deepEqual(checks.map(item => item.level), ['import', 'basic', 'scenario'])
    assert.equal(new Set(checks.map(item => item.packageVersion)).size, 1)
    assert.ok(checks.every(item => item.npm && item.id.includes(name + '@' + item.packageVersion)))
  }
})

// 检查原生参考执行器实际执行并返回结果，涵盖夹具清理、子进程拒绝、二进制、流、取消和 Worker。
test('ecosystemReferenceExercisesBehavior', async () => {
  const cases = await ecosystemCases()
  const results = await executeSuite(new NodeReferenceAdapter(), cases)
  for (const [index, row] of results.entries()) {
    assert.equal(row.status, 'pass', row.id + ' ' + (row.error?.message ?? row.stderr))
    assert.equal(row.exitCode, cases[index].expectedExit ?? 0)
    if (cases[index].level === 'import') assert.equal(row.value, cases[index].packageVersion)
  }
  const read = id => JSON.parse(results.find(row => row.id === id).value)
  const scenario = name => read(cases.find(item => item.packageName === name && item.level === 'scenario').id)
  assert.equal(scenario('ms').at(-1), '2024-03-01T01:29:30.000Z')
  assert.deepEqual(scenario('semver'), ['1.10.0', ['1.9.1', '1.10.0']])
  assert.deepEqual(scenario('dayjs'), ['2024-01-31', '2024-02-29 15:00', 41761])
  assert.deepEqual(scenario('lodash-es'), [['a', 5], ['b', 9]])
  assert.deepEqual(read('platform/files-rename'), ['0080ff0a', 2, [255, 10], false])
  assert.deepEqual(read('integration/memory-fixtures'), ['0080ff0a2a', 4, false])
  assert.deepEqual(read('platform/files-watch-close'), [true, '样本.bin', 5])
  assert.deepEqual(read('platform/process-inputs'), [['a b', '中文'], '示例', false])
  assert.deepEqual(read('platform/denied-child'), Array(4).fill(['ERR_ACCESS_DENIED', 'ChildProcess', 'node-compat-missing-command']))
  assert.deepEqual(read('platform/worker-directory'), ['0080ff0a'])
  assert.deepEqual(read('platform/iterator-listener-state'), {
    complete: [false, false], closed: [false, false], preserve: [false, false], destroy: [false, false],
  })
  assert.deepEqual(read('platform/vm-port-realm'), [false, false])
  assert.deepEqual(read('integration/worker-transfer'), [0, 'Uint8Array', 42, 255])
  assert.deepEqual(read('integration/loopback-dispose'), [
    ['net', '127.0.0.1', true, 1, null],
    ['http', '127.0.0.1', true, 2, 'ERR_SERVER_NOT_RUNNING'],
    ['dgram', '127.0.0.1', true, 1, null],
  ])
  assert.deepEqual(read('integration/stream-pipeline'), ['ABÉ', true])
  const rejected = ['rejected', 'AbortError', 'ABORT_ERR']
  assert.deepEqual(read('integration/abort-event-and-timer'), [0, rejected, rejected])
})

// 命令、CPU 均只在各自的授权选项下验证，成功样本不得改变默认权限。
test('authorizedCasesUseSeparateModes', async () => {
  const cases = processModeCases()
  const rows = await executeSuite(new NodeReferenceAdapter(), cases)
  for (const row of rows) {
    assert.equal(row.status, 'pass', row.id + ' ' + (row.error?.message ?? row.stderr))
    const output = /^behavior\/process-fds-(default|memory)$/.test(row.id)
    assert.equal(row.stdout, output ? 'bc中文' : '', row.id)
    assert.equal(row.stderr, output ? 'deabcf' : '', row.id)
  }
  const read = name => JSON.parse(rows.find(row => row.id === 'behavior/' + name).value)
  const sample = name => cases.find(item => item.id === 'behavior/' + name)
  assert.equal(sample('process-node-release-metadata').mode, 'node-release-metadata')
  assert.equal(read('process-node-release-metadata').version, process.version)
  for (const [name, label] of [
    ['process-child-spawn', 'spawn'], ['process-promisified-exec', 'exec'], ['process-promisified-exec-file', 'execFile'],
  ]) {
    assert.equal(sample(name).mode, 'script-command')
    assert.equal(sample(name).verificationTypes['node:child_process.' + label], 'call')
    assert.deepEqual(read(name), {
      events: ['spawn', ['exit', 0, null], ['close', 0, null]],
      stdout: 'stdout:' + label + ':完成', stderr: 'stderr:' + label,
    })
  }
  for (const [name, mode, owner] of [
    ['process-cpu-usage', 'app-process-cpu', 'Android 宿主应用进程'],
    ['process-thread-cpu-usage', 'app-main-thread-cpu', 'Android 宿主应用主线程'],
  ]) {
    assert.equal(sample(name).mode, mode)
    assert.equal(sample(name).measurement.android, owner)
    assert.deepEqual(read(name), { user: true, system: true })
  }
})

// 两个实际构造器分别完成三帧交换，前一条连接释放之后才启动另一条。
test('webSocketEntriesUseSeparateLoopbacks', async () => {
  const cases = webSocketModeCases()
  const adapter = new NodeReferenceAdapter()
  const run = adapter.execute.bind(adapter)
  let active = false
  adapter.execute = async item => {
    assert.equal(active, false)
    active = true
    try {
      return await run(item)
    } finally {
      active = false
    }
  }
  const rows = await executeSuite(adapter, cases)
  assert.equal(rows.length, 2)
  for (const [index, entry] of ['node:http.WebSocket', 'global.WebSocket'].entries()) {
    const item = cases[index]
    assert.equal(item.mode, 'websocket-loopback')
    assert.equal(item.verificationTypes[entry], 'constructor')
    assert.equal(item.verifiedApis.includes(index ? 'node:http.WebSocket' : 'global.WebSocket'), false)
    assert.equal(rows[index].status, 'pass')
    assert.equal(rows[index].stdout, '')
    assert.equal(rows[index].stderr, '')
    assert.deepEqual(JSON.parse(rows[index].value), {
      states: [0, 1, 2, 3], buffered: [0, 9, 0], messages: ['你好', [0, 255, 42]],
      protocol: 'echo', extensions: '', close: [1000, 'done', true],
    })
  }
})
