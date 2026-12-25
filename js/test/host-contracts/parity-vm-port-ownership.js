const assert = require('node:assert/strict')
const vm = require('node:vm')
const { once } = require('node:events')
const { MessageChannel, moveMessagePortToContext } = require('node:worker_threads')

// 拒绝把发送端随消息移交。列表中排在前面的缓冲区和其他端点仍须属于发送方。
const context = vm.createContext({})
const primary = new MessageChannel()
const second = new MessageChannel()
context.port = moveMessagePortToContext(primary.port1, context)
context.other = moveMessagePortToContext(second.port1, context)
try {
  const received = once(primary.port2, 'message')
  const nested = once(second.port2, 'message')
  const result = vm.runInContext(`
    const buffer = new ArrayBuffer(4)
    const outcomes = []
    for (const list of [[buffer, other, port], new Set([port]), { transfer: [port] }, { transfer: null }, 1]) {
      try {
        port.postMessage('unexpected', list)
        outcomes.push('sent')
      } catch (error) {
        outcomes.push([error.name, error.code])
      }
    }
    other.postMessage('second', { transfer: undefined })
    port.postMessage('primary', {})
    JSON.stringify([buffer.byteLength, outcomes])
  `, context)
  const clone = ['DataCloneError', 25]
  const invalid = ['TypeError', 'ERR_INVALID_ARG_TYPE']
  assert.deepEqual(JSON.parse(result), [4, [clone, clone, clone, invalid, invalid]])
  assert.deepEqual(await received, ['primary'])
  assert.deepEqual(await nested, ['second'])
} finally {
  context.port.close()
  context.other.close()
  primary.port2.close()
  second.port2.close()
}
'ok'
