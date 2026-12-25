import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AndroidAdapter, deviceSource } from '../android.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite, validateCases } from '../protocol.mjs'

const item = (id, source, options = {}) => ({ id, source, filename: id + '.js', ...options })

// 临时目录不能通过文件名或附件路径跨越，避免用例 ID 重复覆盖结果。
test('validateCaseIdentityAndFiles', () => {
  const example = item('one', 'return 42')
  assert.throws(() => validateCases([example, example]), /duplicate/)
  for (const path of ['../escaped', 'a/../b', 'C:\\x', '/root', 'one.js']) {
    assert.throws(() => validateCases([{ ...example, fixtures: [{ path, base64: '' }] }]), /path/)
  }
  assert.throws(() => new AndroidAdapter(), /serial/)
})

// 不同调用独占全局和文件目录，标准流、显式退出、拒绝和超时均须可区分。
test('referenceLifecycle', async () => {
  const rows = await executeSuite(new NodeReferenceAdapter(), [
    item('writer', "globalThis.privateState = 1; require('fs').writeFileSync('out','a'); return 'ready'"),
    item('reader', "return [typeof privateState,require('fs').existsSync('out')]"),
    item('streams', "console.error('error'); process.stdout.write('log'); return 'done'"),
    item('failure', "require('assert').equal(1, 2)"),
    item('skip', "throw Object.assign(new Error('condition'), { code: 'ERR_TEST_SKIP' })"),
    item('exit', 'process.exit(7)', { expectedExit: 7 }),
    item('late', 'await new Promise(resolve => setTimeout(resolve, 10000))', { timeoutMs: 500 }),
    item('fixture', "return require('fs').readFileSync('fixtures/input').toString('hex')", {
      fixtures: [{ path: 'fixtures/input', base64: 'AP8=' }],
    }),
  ])
  assert.deepEqual(rows.map(row => row.status), ['pass', 'pass', 'pass', 'fail', 'skip', 'pass', 'timeout', 'pass'])
  assert.equal(rows[1].value, '["undefined",false]')
  assert.equal(rows[1].returnType, 'object')
  assert.equal(rows[2].stdout, 'log')
  assert.equal(rows[2].value, 'done')
  assert.equal(rows[2].returnType, 'string')
  assert.equal(rows[2].stderr, 'error\n')
  assert.equal(rows[3].error.code, 'ERR_ASSERTION')
  assert.equal(rows[5].exitCode, 7)
  assert.equal(rows[7].value, '00ff')
})

// 允许宿主按同一协议逐条提供会话，即使求值失败也要释放当前和整批资源。
test('adapterAlwaysDisposes', async () => {
  const calls = []
  const adapter = {
    name: 'sample',
    initialize() { calls.push('init') },
    execute() { throw Error('interrupted') },
    reset() { calls.push('reset') },
    dispose() { calls.push('dispose') },
  }
  await assert.rejects(executeSuite(adapter, [item('example', 'return 0')]), /interrupted/)
  assert.deepEqual(calls, ['init', 'reset', 'dispose'])
})

// 输入当作数据传入，不能被串接进测试代码作为指令执行。
test('deviceArgumentsStayData', () => {
  const code = deviceSource(item('sample', 'return process.argv', { args: ['\n";throw 1;//'] }))
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  assert.doesNotThrow(() => new AsyncFunction(code))
})
