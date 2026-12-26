import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AndroidAdapter, runAndroidBatches } from '../android.mjs'

const metadata = { platform: 'android', arch: 'arm64-v8a', sdk: 35, runtimeVersion: 'test-engine' }
const cases = count => Array.from({ length: count }, (_, id) => ({
  id: 'case/' + id, filename: 'case/' + id + '.cjs', source: 'return 42',
}))

function records(rows, details = metadata) {
  const content = [details]
  for (const { id, status = 'pass' } of rows) {
    content.push({ id, started: true })
    if (status !== 'interrupted') content.push({ id, status })
  }
  return { status: 'OK (1 test)', output: content.map(row => JSON.stringify(row)).join('\n') + '\n' }
}

// 大批次按顺序完整交付。换连接不能丢失上一批结束或下一批开始的结果。
test('androidBatchesPreserveCompletePlan', async () => {
  const tests = cases(275)
  const batches = []
  const run = await runAndroidBatches(tests, async pending => {
    batches.push(pending.length)
    return records(pending)
  })
  assert.deepEqual(batches, [128, 128, 19])
  assert.deepEqual(run.results.map(row => row.id), tests.map(row => row.id))
  assert.deepEqual(run.metadata, metadata)
  assert.ok(run.results.every(row => row.status === 'pass' && row.runtimeVersion === metadata.runtimeVersion))
})

// 失败的项目保留原结论。失去引擎后只重新分发未开始的任务，包含仅收到开始标记的进程退出。
test('androidBatchesPreserveFailuresWithoutRetries', async () => {
  for (const status of ['crash', 'timeout', 'error', 'interrupted']) {
    const tests = cases(4)
    const observed = []
    const run = await runAndroidBatches(tests, async pending => {
      observed.push(pending.map(test => test.id))
      if (observed.length === 1) {
        const batch = records([pending[0], { ...pending[1], status }])
        if (status === 'interrupted') batch.status = 'Process exited'
        return batch
      }
      return records(pending)
    })
    assert.deepEqual(observed, [['case/0', 'case/1', 'case/2', 'case/3'], ['case/2', 'case/3']])
    assert.deepEqual(run.results.map(row => row.status), ['pass', status === 'interrupted' ? 'crash' : status, 'pass', 'pass'])
  }
})

// 元数据变化、意外截断和乱序属于运行器错误，不能当作正常的批次切换。
test('androidBatchesRejectUnexpectedInput', async () => {
  const tests = cases(2)
  await assert.rejects(runAndroidBatches(tests, () => records([])), /Incomplete/)
  await assert.rejects(runAndroidBatches(tests, () => records([tests[0]])), /Incomplete/)
  await assert.rejects(runAndroidBatches(tests, () => records([tests[1]])), /Out-of-order/)
  await assert.rejects(runAndroidBatches(tests, () => records([tests[0], tests[0]])), /Out-of-order/)
  await assert.rejects(runAndroidBatches(tests, pending => pending.length === 2
    ? records([{ ...pending[0], status: 'timeout' }])
    : records(pending, { ...metadata, runtimeVersion: 'different' })), /runtime changed/)
})

// 仪器异常退出不能覆盖此前的超时结论，也不能把没有启动记录的剩余用例当成已经成功。
test('androidBatchesAttachConfirmedPrefixAcrossConnections', async () => {
  const tests = cases(132)
  let calls = 0
  await assert.rejects(runAndroidBatches(tests, pending => {
    if (++calls === 1) return records(pending)
    const batch = records([pending[0], { ...pending[1], status: 'timeout' }])
    return { ...batch, status: 'Process exited' }
  }), error => {
    assert.match(error.message, /Incomplete instrumentation/)
    assert.deepEqual(error.metadata, metadata)
    assert.deepEqual(error.results.map(row => row.id), tests.slice(0, 130).map(row => row.id))
    assert.equal(error.results.at(-1).status, 'timeout')
    assert.equal(error.activeId, null)
    assert.deepEqual(error.unconfirmedIds, ['case/130', 'case/131'])
    return true
  })
  assert.equal(calls, 2)
})

// 缺失结束标记、半行、无效结果与未知进程状态都保留当前 ID，不能自动改记崩溃并续跑。
test('androidBatchesKeepUnconfirmedCaseSeparate', async () => {
  const tests = cases(4)
  const { output } = records([tests[0], { ...tests[1], status: 'interrupted' }])
  for (const [tail, status] of [
    ['', 'OK (1 test)'],
    ['', 'Instrumentation disconnected'],
    ['{"id":"case/1","st', 'Process exited'],
    ['{"id":"case/1","st\n', 'OK (1 test)'],
    ['{"id":"case/1","status":"unknown"}\n', 'OK (1 test)'],
    ['{"id":"case/2","status":"pass"}\n', 'OK (1 test)'],
  ]) {
    let calls = 0
    await assert.rejects(runAndroidBatches(tests, () => {
      calls++
      return { output: output + tail, status }
    }), error => {
      assert.deepEqual(error.results, [{ ...metadata, id: 'case/0', status: 'pass' }])
      assert.equal(error.activeId, 'case/1')
      assert.deepEqual(error.unconfirmedIds, ['case/2', 'case/3'])
      return true
    })
    assert.equal(calls, 1)
  }
})

// 模拟 ADB 超时、读取中断和清理失败。始终先取回前缀，再清理，保留最先出现的传输错误。
test('androidAdapterReadsResultsAfterTransportFailure', async () => {
  const tests = cases(3)
  const { output } = records([tests[0], { ...tests[1], status: 'interrupted' }])
  for (const fault of ['instrument', 'read', 'cleanup']) {
    const commands = []
    const adapter = new AndroidAdapter('mock', async (serial, args) => {
      assert.equal(serial, 'mock')
      const command = args[1] === 'am' ? 'instrument' : args[2].includes('cat >') ? 'upload'
        : args[2].includes('rm -f') ? 'cleanup' : 'read'
      commands.push(command)
      if (command === 'instrument') {
        if (fault === command) throw Error('instrument timeout')
        return 'OK (1 test)'
      }
      if (command === 'read') {
        if (fault === command) throw Object.assign(Error('read failed'), { stdout: output + '{"id":' })
        return fault === 'cleanup' ? records(tests).output : output
      }
      if (command === 'cleanup') throw Error('cleanup failed')
    })
    await assert.rejects(adapter.executeBatch(tests), error => {
      assert.ok(error.message.startsWith(fault))
      assert.deepEqual(error.metadata, metadata)
      assert.deepEqual(error.results.map(row => row.id), fault === 'cleanup' ? tests.map(row => row.id) : ['case/0'])
      assert.equal(error.activeId, fault === 'cleanup' ? null : 'case/1')
      assert.deepEqual(error.unconfirmedIds, fault === 'cleanup' ? [] : ['case/2'])
      return true
    })
    assert.deepEqual(commands, ['upload', 'instrument', 'read', 'cleanup'])
  }
})

// 没有可读现场时，所有 ID 均待确认，保留最初的错误。
test('androidBatchesPreservePlanWithoutOutput', async () => {
  const tests = cases(2)
  await assert.rejects(runAndroidBatches(tests, async () => {
    throw Error('transport disconnected')
  }), error => {
    assert.equal(error.message, 'transport disconnected')
    assert.equal(error.metadata, null)
    assert.deepEqual(error.results, [])
    assert.equal(error.activeId, null)
    assert.deepEqual(error.unconfirmedIds, ['case/0', 'case/1'])
    return true
  })
})
