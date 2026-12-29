import { streamIteratorFlag } from './protocol.mjs'

// 同一源只拉取一次，快读者不能移除慢读者尚未取得的批次。取消后原异常传给每个读者。
async function shared(require, sync) {
  const assert = require('node:assert/strict')
  const api = require('node:stream/iter')
  const create = sync ? api.shareSync : api.share
  const key = sync ? Symbol.iterator : Symbol.asyncIterator
  let pulls = 0
  function* source() {
    for (const value of ['a', 'b']) {
      pulls++
      yield value
    }
  }
  const group = create(source())
  assert.equal(group.constructor.name, sync ? 'SyncShareImpl' : 'ShareImpl')
  const fast = group.pull()[key]()
  const slow = group.pull()[key]()
  assert.equal(group.consumerCount, 2)
  const first = await fast.next()
  assert.deepEqual(Object.keys(first), ['done', 'value'])
  assert.equal(first.value[0][0], 97)
  assert.equal(pulls, 1)
  if (sync) {
    // 文档中有该字段，锁定版在积压时仍未公开。只登记缺席，不计作取值成功。
    assert.equal('bufferSize' in group, false)
  }
  assert.equal((await slow.next()).value[0][0], 97)
  assert.equal(pulls, 1)
  const failure = new Error('stop sharing')
  assert.equal(group.cancel(failure), undefined)
  assert.equal(group.consumerCount, 0)
  for (const reader of [fast, slow]) {
    if (sync) assert.throws(() => reader.next(), error => error === failure)
    else await assert.rejects(reader.next(), error => error === failure)
  }
  const spare = create(['unused'])
  const unused = spare.pull()[key]()
  assert.equal(spare[Symbol.dispose](), undefined)
  assert.equal(spare.consumerCount, 0)
  assert.equal((await unused.next()).done, true)
  return 'ok'
}

// 单个消费者离开不影响其他消费者。工厂返回的 broadcast 对象才是 push/cancel 的接收者。
async function subscribers(require) {
  const assert = require('node:assert/strict')
  const { broadcast } = require('node:stream/iter')
  const { writer, broadcast: hub } = broadcast()
  assert.equal(hub.constructor.name, 'BroadcastImpl')
  const first = hub.push()[Symbol.asyncIterator]()
  const second = hub.push()[Symbol.asyncIterator]()
  assert.equal(hub.consumerCount, 2)
  await writer.write('first')
  assert.equal(Buffer.concat((await first.next()).value).toString(), 'first')
  assert.equal(Buffer.concat((await second.next()).value).toString(), 'first')
  await first.return()
  assert.equal(hub.consumerCount, 1)
  const failure = new Error('broadcast cancelled')
  const pending = second.next()
  assert.equal(hub.cancel(failure), undefined)
  await assert.rejects(pending, error => error === failure)
  assert.equal(hub.consumerCount, 0)
  assert.equal(writer.canWrite, null)
  const spare = broadcast()
  const unused = spare.broadcast.push()[Symbol.asyncIterator]()
  assert.equal(spare.broadcast[Symbol.dispose](), undefined)
  assert.equal(spare.broadcast.consumerCount, 0)
  assert.equal((await unused.next()).done, true)
  return 'ok'
}

// 分别用两类写入器驱动真实读端。结束与异步释放等待同一个 Promise，交付 UTF-8 字节数。
async function writing(require, factory) {
  const assert = require('node:assert/strict')
  const api = require('node:stream/iter')
  const multicast = factory === 'broadcast'
  function open() {
    const pair = api[factory]()
    const source = multicast ? pair.broadcast.push() : pair.readable
    return { writer: pair.writer, reader: source[Symbol.asyncIterator]() }
  }
  const { writer, reader } = open()
  assert.equal(writer.constructor.name, multicast ? 'BroadcastWriter' : 'PushWriter')
  assert.equal(writer.canWrite, true)
  assert.equal(await writer.write('中'), undefined)
  assert.equal(writer.writeSync('b'), true)
  assert.equal(await writer.writev(['c', Uint8Array.of(100)]), undefined)
  assert.equal(writer.writevSync([Uint8Array.of(101), 'f']), true)
  assert.equal(writer.endSync(), -1)
  assert.equal(writer.canWrite, null)
  const end = writer.end()
  const cleanup = writer[Symbol.asyncDispose]()
  assert.equal(cleanup, end)
  const batches = []
  for (;;) {
    const { done, value } = await reader.next()
    if (done) break
    batches.push(Buffer.concat(value).toString())
  }
  assert.deepEqual(batches, multicast ? ['中', 'b', 'cd', 'ef'] : ['中bcdef'])
  assert.equal(await cleanup, 8)
  assert.equal(writer.endSync(), 8)
  assert.equal(await writer[Symbol.asyncDispose](), undefined)
  assert.equal(writer.writeSync('late'), false)
  await assert.rejects(writer.write('late'), { code: 'ERR_INVALID_STATE' })

  const failed = open()
  const reason = new Error('write failed')
  assert.equal(failed.writer.writeSync('kept'), true)
  assert.equal(failed.writer.fail(reason), undefined)
  assert.equal(failed.writer.canWrite, null)
  // 单读者先取已接受的数据，广播消费者则立即看到失败。
  if (!multicast) assert.equal(Buffer.concat((await failed.reader.next()).value).toString(), 'kept')
  await assert.rejects(failed.reader.next(), error => error === reason)
  await assert.rejects(failed.writer.end(), error => error === reason)
  if (multicast) {
    assert.equal(failed.writer.writeSync(null), false)
    assert.equal(failed.writer.writevSync([null]), false)
    await assert.rejects(failed.writer.write(null), error => error === reason)
    await assert.rejects(failed.writer.writev([null]), error => error === reason)
  }

  const abandoned = open()
  const controller = new AbortController()
  if (multicast) {
    await assert.rejects(abandoned.writer.write(null, { signal: controller.signal }), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  assert.equal(await abandoned.writer[Symbol.asyncDispose](), undefined)
  await assert.rejects(abandoned.reader.next(), { code: 'ERR_INVALID_STATE' })
  return 'ok'
}

export function iterInstanceCases() {
  const module = 'node:stream/iter'
  function sample(label, run, argument, prefix, getter, methods, absent = []) {
    const id = 'behavior/iter-instance-' + label
    const sourceVerificationTypes = { [prefix + '.' + getter]: 'getter' }
    for (const method of methods) {
      const key = prefix + (method.startsWith('[') ? '' : '.') + method
      sourceVerificationTypes[key] = 'call'
    }
    for (const path of absent) sourceVerificationTypes[path] = 'absent'
    return {
      id, filename: id + '.cjs', category: 'behavior', flags: [streamIteratorFlag],
      modules: [module], apis: Object.keys(sourceVerificationTypes), sourceVerificationTypes,
      source: 'return await (' + run.toString() + ')(require, ' + JSON.stringify(argument) + ')',
    }
  }
  const methods = ['write', 'writeSync', 'writev', 'writevSync', 'end', 'endSync', 'fail', '[Symbol.asyncDispose]']
  const sharedMethods = ['pull', 'cancel', '[Symbol.dispose]']
  return [
    sample('share', shared, false, module + '.Share.prototype', 'consumerCount', sharedMethods),
    sample('share-sync', shared, true, module + '.SyncShare.prototype', 'consumerCount', sharedMethods,
      [module + '.SyncShare.prototype.bufferSize']),
    sample('broadcast', subscribers, null, module + '.broadcast', 'consumerCount', ['push', 'cancel', '[Symbol.dispose]']),
    sample('push-writer', writing, 'push', module, 'canWrite', methods),
    sample('broadcast-writer', writing, 'broadcast', module, 'canWrite', methods),
  ]
}
