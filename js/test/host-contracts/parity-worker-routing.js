const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Worker, postMessageToThread: send, threadId } = require('node:worker_threads')
assert.equal(threadId, 0)
assert.equal(send.length, 4)
assert.equal((await import('node:worker_threads')).postMessageToThread, send)
await assert.rejects(send(0, 'self'), { code: 'ERR_WORKER_MESSAGING_SAME_THREAD' })
await assert.rejects(send(0, 'invalid', -1), { code: 'ERR_OUT_OF_RANGE' })
await assert.rejects(send(0, 'invalid', [], null), { code: 'ERR_INVALID_ARG_TYPE' })

// 目标线程可接收不同来源的消息。进程事件与父端口的 message 分开，抛出的异常只通知发送方。
const target = new Worker(`
  const { parentPort, threadId, postMessageToThread } = require('node:worker_threads')
  process.on('workerMessage', (value, source) => {
    if (value === 'throw') throw new Error('receiver failure')
    if (value === 'reply') {
      postMessageToThread(0, { from: threadId, source, answer: 42 }).catch(error => {
        parentPort.postMessage(error.code)
      })
      return
    }
    parentPort.postMessage({ source, value })
  })
  parentPort.on('message', value => parentPort.postMessage(['ordinary', value]))
  parentPort.postMessage('ready')
`, { eval: true })
const targetId = target.threadId
let sibling
let nested
try {
  assert.deepEqual(await once(target, 'message'), ['ready'])
  const incoming = once(target, 'message')
  const bytes = Uint8Array.of(0, 128, 255)
  const item = { bytes, data: 7n }
  item.self = item
  assert.equal(await send(targetId, item, [bytes.buffer], 5000), undefined)
  assert.equal(bytes.byteLength, 0)
  const [{ value, source }] = await incoming
  assert.equal(source, threadId)
  assert.equal(value.self, value)
  assert.equal(value.data, 7n)
  assert.deepEqual([...value.bytes], [0, 128, 255])
  await assert.rejects(send(targetId, 'throw', 5000), { code: 'ERR_WORKER_MESSAGING_ERRORED' })
  await assert.rejects(send(targetId, () => {}), { name: 'DataCloneError' })
  const direct = once(process, 'workerMessage')
  await send(targetId, 'reply', 5000)
  assert.deepEqual(await direct, [{ from: targetId, source: 0, answer: 42 }, targetId])
  const ordinary = once(target, 'message')
  target.postMessage('normal')
  assert.deepEqual(await ordinary, [['ordinary', 'normal']])

  // 同级 Worker 直接向目标投递；无 workerMessage 监听器的一端返回明确错误。
  sibling = new Worker(`
    const { parentPort, postMessageToThread } = require('node:worker_threads')
    parentPort.on('message', async id => {
      await postMessageToThread(id, 'sibling', 5000)
      parentPort.postMessage('delivered')
    })
    parentPort.postMessage('ready')
  `, { eval: true })
  await once(sibling, 'message')
  await assert.rejects(send(sibling.threadId, 'unused', 5000), { code: 'ERR_WORKER_MESSAGING_FAILED' })
  const relayed = once(target, 'message')
  const confirmed = once(sibling, 'message')
  sibling.postMessage(targetId)
  assert.deepEqual(await relayed, [{ source: sibling.threadId, value: 'sibling' }])
  assert.deepEqual(await confirmed, ['delivered'])

  // 孙线程直接向根线程发送。编号与父线程、相邻线程及根线程都不能重用。
  const fromGrandchild = once(process, 'workerMessage')
  nested = new Worker(`
    const { Worker, parentPort } = require('node:worker_threads')
    const child = new Worker(
      "const { threadId, postMessageToThread, parentPort } = require('node:worker_threads');" +
      "parentPort.once('message', () => {});" +
      "postMessageToThread(0, threadId, 5000).then(() => parentPort.close())",
      { eval: true })
    child.on('exit', code => parentPort.postMessage(code))
  `, { eval: true })
  const completed = once(nested, 'message')
  const [id, sender] = await fromGrandchild
  assert.equal(sender, id)
  assert.ok(![0, targetId, sibling.threadId, nested.threadId].includes(id))
  assert.deepEqual(await completed, [0])
  await assert.rejects(send(targetId, 'throw', 0), { code: 'ERR_WORKER_MESSAGING_TIMEOUT' })
  await target.terminate()
  await assert.rejects(send(targetId, 1, 5000), { code: 'ERR_WORKER_MESSAGING_FAILED' })
} finally {
  await Promise.all([target.terminate(), sibling?.terminate(), nested?.terminate()])
}
'ok'
