import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deviceSource } from '../android.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'

function job(id, source, options = {}) {
  return { id, filename: 'cases/' + id + '.cjs', source, ...options }
}

// 协议事件与内存资源开关独立下发，未登记的参数不能转发给原生进程或设备脚本。
test('inspectorEventsRequireExplicitFlags', async () => {
  const flags = ['--experimental-network-inspection', '--experimental-storage-inspection']
  const resource = '--experimental-inspector-network-resource'
  const source = "return process.execArgv.filter(flag => flag !== '--no-warnings')"
  const input = [job('ordinary', source), job('events', source, {
    flags: [...flags, '--experimental-webstorage', '--not-a-node-option'],
  }), job('resources', source, { flags: [resource, '--not-a-node-option', resource] })]
  const [ordinary, events, resources] = await executeSuite(new NodeReferenceAdapter(), input)
  assert.equal(ordinary.status, 'pass')
  assert.deepEqual(JSON.parse(ordinary.value), [])
  assert.equal(events.status, 'pass')
  assert.deepEqual(JSON.parse(events.value), [...flags, '--experimental-webstorage'])
  assert.equal(resources.status, 'pass')
  assert.deepEqual(JSON.parse(resources.value), [resource])
  assert.ok(!deviceSource(input[0]).includes(resource))
  assert.ok(!deviceSource(input[1]).includes(resource))
  assert.ok(deviceSource(input[2]).includes(resource))
  assert.doesNotMatch(deviceSource(input[2]), /not-a-node-option/)
  for (const name of flags) {
    assert.ok(!deviceSource(input[0]).includes(name))
    assert.ok(deviceSource(input[1]).includes(name))
    assert.ok(!deviceSource(input[2]).includes(name))
  }
  assert.doesNotMatch(deviceSource(input[1]), /experimental-webstorage|not-a-node-option/)
})

// 两个 Web 选项只由会话启动配置提供，既不重复下发，也不能通过修改公开参数启用。
test('webGlobalsAreSelectedIndependently', async () => {
  const storage = '--experimental-webstorage'
  const events = '--experimental-eventsource'
  const source = `
    const initial = process.execArgv.filter(flag => flag !== '--no-warnings')
    process.execArgv.push('--experimental-eventsource', '--experimental-webstorage')
    return [initial, typeof Storage, typeof EventSource]
  `
  const options = [[], [storage], [events], [events, storage]]
  const rows = await executeSuite(new NodeReferenceAdapter(), options.map((flags, index) =>
    job('web-' + index, source, { flags: [...flags, ...flags, '--not-a-node-option'] })))
  for (const [index, flags] of options.entries()) {
    assert.equal(rows[index].status, 'pass')
    assert.deepEqual(JSON.parse(rows[index].value), [
      flags, flags.includes(storage) ? 'function' : 'undefined', flags.includes(events) ? 'function' : 'undefined',
    ])
  }
})

// 脚本先返回也必须等待进程结束。迟到的断言失败和仍保活的定时器不能沿用暂存的成功结果。
test('lateCallbackAndLiveTimerOverrideInitialResult', async () => {
  const [callback, timer] = await executeSuite(new NodeReferenceAdapter(), [
    job('callback', `
      setImmediate(() => require('node:assert/strict').fail('late assertion'))
      return 'provisional'
    `),
    job('timer', "setInterval(() => {}, 10000); return 'provisional'", { timeoutMs: 1000 }),
  ])
  assert.equal(callback.status, 'fail')
  assert.equal(callback.error.code, 'ERR_ASSERTION')
  assert.match(callback.error.message, /late assertion/)
  assert.equal(timer.status, 'timeout')
  assert.equal(timer.exitCode, null)
})

// 主动退出、意外结束和未结算的 Promise 必须区分，退出码相同也不能证明测试运行到了结尾。
test('explicitExitDiffersFromMissingCompletion', async () => {
  const [explicit, early, pending, settled, wrong] = await executeSuite(new NodeReferenceAdapter(), [
    job('explicit', 'process.exit(0)', { expectedExit: 0 }),
    job('early', 'process.exit(0)'),
    job('pending', 'await new Promise(() => {})', { expectedExit: 0 }),
    job('settled', "await new Promise(resolve => process.once('beforeExit', resolve)); return 'done'"),
    job('wrong', "process.exitCode = 3; return 'finished'"),
  ])
  assert.equal(explicit.status, 'pass')
  for (const result of [early, pending]) {
    assert.equal(result.status, 'fail')
    assert.equal(result.exitCode, 0)
  }
  assert.equal(settled.status, 'pass')
  assert.equal(settled.value, 'done')
  assert.equal(wrong.status, 'fail')
  assert.equal(wrong.exitCode, 3)
})

// 拼接后看似相同的输出要区分日志、返回值和类型，特殊数值保留自身语义。
test('returnTypesAndOutputBoundaries', async () => {
  const tests = [
    job('number', "process.stdout.write('a'); return 1"),
    job('string', "process.stdout.write('a'); return '1'"),
    job('empty', "process.stdout.write('a1'); return ''"),
    job('negativeZero', 'return -0'),
    job('bigint', 'return 1n'),
  ]
  const results = await executeSuite(new NodeReferenceAdapter(), tests)
  assert.deepEqual(results.map(row => row.id), tests.map(row => row.id))
  assert.deepEqual(results.map(row => [row.status, row.stdout, row.returnType, row.value]), [
    ['pass', 'a', 'number', '1'],
    ['pass', 'a', 'string', '1'],
    ['pass', 'a1', 'string', ''],
    ['pass', '', 'number', '-0'],
    ['pass', '', 'bigint', '1'],
  ])
})

// 在原生 Node 中执行设备端脚本包装，覆盖参数、写回调和分段 UTF-8 编码，不代替设备验证。
test('deviceScriptPreservesArgumentsAndSplitWrites', async () => {
  const sample = job('sample', `
    await new Promise(done => process.stdout.write(Buffer.from([0xe6, 0xb1]), done))
    process.stdout.write(Buffer.from([0x89]))
    console.error('notice')
    return [process.argv[2], __filename, __dirname]
  `, { args: ['\n";throw Error();//'] })
  const [native, wrapped] = await executeSuite(new NodeReferenceAdapter(), [
    sample,
    job('wrapped', deviceSource(sample)),
  ])
  assert.equal(native.status, 'pass')
  assert.equal(native.stdout, '汉')
  assert.equal(native.stderr, 'notice\n')
  assert.equal(wrapped.status, 'pass')
  assert.equal(wrapped.stdout, '')
  assert.equal(wrapped.stderr, '')
  const record = JSON.parse(wrapped.value)
  for (const key of ['stdout', 'stderr', 'value', 'returnType', 'status', 'exitCode']) {
    assert.equal(record[key], native[key])
  }
})

// 在建立工作目录和进程前拦截路径穿越，允许多级相对路径且不把本机工作目录写进结果。
test('fixtureNamesAndWorkspacePrivacy', async () => {
  const adapter = new NodeReferenceAdapter()
  const fixture = { path: 'nested/目录/样本.bin', base64: 'AP8=' }
  await assert.rejects(adapter.execute(job('outside', "throw Error('must not execute')", {
    filename: '../outside.cjs',
  })), /path/)
  await assert.rejects(adapter.execute(job('duplicate', 'return true', {
    fixtures: [fixture, fixture],
  })), /path/)
  const [row] = await executeSuite(adapter, [job('workspace', `
    const bytes = require('node:fs').readFileSync('nested/目录/样本.bin')
    process.stderr.write(process.cwd())
    return [bytes.toString('hex'), process.cwd()]
  `, { fixtures: [fixture], normalize: ['cwd'] })])
  assert.equal(row.status, 'pass')
  assert.deepEqual(JSON.parse(row.value), ['00ff', '<cwd>'])
  assert.equal(Object.hasOwn(row, 'cwd'), false)
  assert.doesNotMatch(JSON.stringify(row), /node-reference-/)
})

// 仅查询权限，不启动任何外部程序。受限用例的进程参数不能改变同批其他用例。
test('childPermissionIsPerInvocation', async () => {
  const query = "return process.permission?.has('child') ?? true"
  const [restricted, normal] = await executeSuite(new NodeReferenceAdapter(), [
    job('denied', query, { denyChildren: true }),
    job('default', query),
  ])
  assert.deepEqual([restricted, normal].map(row => [row.status, row.returnType, row.value]), [
    ['pass', 'boolean', 'false'],
    ['pass', 'boolean', 'true'],
  ])
})

// 丢失、重复、乱序和非法状态都应使批量适配器失败，失败后照常释放资源。
test('batchProtocolRejectsMisattributedResults', async () => {
  const tests = [job('left', 'return 1'), job('right', 'return 2')]
  const [left, right] = tests.map(({ id }) => ({ id, status: 'pass' }))
  for (const rows of [[left], [left, left], [right, left], [left, { ...right, status: 'unknown' }]]) {
    let disposed = 0
    const adapter = {
      name: 'invalid-batch',
      async initialize() {},
      async executeBatch() { return rows },
      async dispose() { disposed++ },
    }
    await assert.rejects(executeSuite(adapter, tests), /incomplete batch|invalid result/)
    assert.equal(disposed, 1)
  }
})
