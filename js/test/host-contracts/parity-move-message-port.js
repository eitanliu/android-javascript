const assert = require('node:assert/strict')
const vm = require('node:vm')
const { MessageChannel, MessagePort, moveMessagePortToContext } = require('node:worker_threads')
assert.equal(moveMessagePortToContext.length, 0)

// 上游明确覆盖的关闭端口错误先于目标上下文校验；不读取或重新移动已经转移的端口。
const closed = new MessageChannel()
closed.port2.close()
assert.throws(() => moveMessagePortToContext(closed.port2, {}), {
  code: 'ERR_CLOSED_MESSAGE_PORT',
  message: 'Cannot send data on closed MessagePort',
})
closed.port1.close()

const context = vm.createContext({ marker: 'child' })
const { port1, port2 } = new MessageChannel()
const other = new MessageChannel()
const received = []
const nested = new Promise(resolve => other.port2.once('message', resolve))
const done = new Promise(resolve => {
  port2.on('message', value => {
    received.push(value)
    if (value.sequence === 3) resolve()
  })
})

let timeout
const deadline = new Promise((_, reject) => {
  timeout = setTimeout(() => reject(new Error('Moved port did not deliver queued replies')), 3000)
})
let moved
try {
  // 在移动之前排队，随后修改原值；对端仍应收到发送时的数据快照。
  const packet = { sequence: 1, items: [1] }
  port2.postMessage(packet)
  packet.items[0] = 99
  moved = moveMessagePortToContext(port1, context)
  assert.notEqual(moved, port1)
  assert.equal(moved instanceof MessagePort, false)
  assert.equal(Object.prototype.toString.call(moved), '[object Object]')
  assert.equal(moved.constructor.name, 'MessagePort')
  assert.equal(moved.onmessage, undefined)
  assert.equal(moved.on, undefined)
  assert.equal(moved.addEventListener, undefined)
  assert.equal(moved.hasRef(), true)
  assert.equal(moved.unref(), undefined)
  assert.equal(moved.hasRef(), false)
  assert.equal(moved.ref(), undefined)
  assert.equal(moved.hasRef(), true)

  // 移动操作本身不会向沙箱添加全局变量，显式赋值后由目标上下文创建并保存监听器。
  assert.equal(vm.runInContext('typeof port', context), 'undefined')
  context.port = moved
  const result = vm.runInContext(`
    const outcomes = []
    port.onmessage = function(event) {
      const packet = event.data
      const reply = {
        sequence: packet.sequence,
        value: packet.items[0],
        marker,
        type: event.type,
        receiver: this === port && event.target === port,
        ownRealm: event instanceof Object && packet instanceof Object && packet.items instanceof Array &&
          event.ports instanceof Array,
        portCount: event.ports.length,
      }
      if (packet.extra) {
        reply.linked = event.ports[0] === packet.extra
        packet.extra.postMessage({ via: 'nested', local: packet.extra.postMessage instanceof Function })
      }
      port.postMessage(reply)
    }
    for (const attempt of [() => port.postMessage(globalThis), () => port.postMessage(() => 1), () => port.postMessage()]) {
      try {
        attempt()
        outcomes.push('missing error')
      } catch (error) {
        outcomes.push([error.name, error.code, error.constructor.name, error instanceof Error])
      }
    }
    JSON.stringify({
      instance: port instanceof Object,
      constructor: port.constructor instanceof Function,
      method: port.postMessage instanceof Function,
      properties: Object.keys(Object.getPrototypeOf(port)).sort(),
      permission: [typeof process, typeof require],
      outcomes,
    })
  `, context)
  assert.deepEqual(JSON.parse(result), {
    instance: true, constructor: true, method: true, properties: ['postMessage', 'start'],
    permission: ['undefined', 'undefined'],
    outcomes: [
      ['DataCloneError', 25, 'DOMException', true],
      ['DataCloneError', 25, 'DOMException', true],
      ['TypeError', 'ERR_MISSING_ARGS', 'TypeError', true],
    ],
  })
  port2.postMessage({ sequence: 2, items: [2] })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(received.length, 0)
  assert.equal(vm.runInContext('port.start()', context), undefined)
  port2.postMessage({ sequence: 3, items: [3], extra: other.port1 }, [other.port1])
  const [, nestedReply] = await Promise.race([Promise.all([done, nested]), deadline])
  assert.deepEqual(nestedReply, { via: 'nested', local: true })
  assert.deepEqual(received.map(item => item.sequence), [1, 2, 3])
  for (const item of received) {
    assert.equal(Object.getPrototypeOf(item), Object.prototype)
    assert.equal(item.value, item.sequence)
    assert.equal(item.marker, 'child')
    assert.equal(item.type, 'message')
    assert.equal(item.receiver, true)
    assert.equal(item.ownRealm, true)
    assert.equal(item.portCount, item.sequence === 3 ? 1 : 0)
  }
  assert.equal(received[2].linked, true)
} finally {
  clearTimeout(timeout)
  moved?.close()
  port2.close()
  other.port2.close()
}

// 已执行过脚本再移入新端口。子上下文等待 Promise 时仍可独立向父端请求和接收数据。
const active = vm.createContext({})
vm.runInContext('let offset = 40', active)
const request = new MessageChannel()
const attached = moveMessagePortToContext(request.port1, active)
active.request = attached
const bytes = Uint8Array.of(10, 2, 6)
const input = { slice: bytes.subarray(1), view: new DataView(bytes.buffer), label: 7n }
input.self = input
let timer
try {
  const timed = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out waiting for a context reply')), 3000)
  })
  const sent = new Promise((resolve, reject) => {
    request.port2.once('message', message => {
      try {
        assert.equal(message, 'ready')
        request.port2.postMessage(input)
        bytes[1] = 1
        resolve()
      } catch (error) {
        reject(error)
      }
    })
  })
  const result = await vm.runInContext(`
    new Promise(resolve => {
      request.onmessage = ({ data }) => {
        const linked = data === data.self && data.slice.buffer === data.view.buffer
        resolve([offset + data.slice[0], data.slice.byteOffset, linked, data.label])
      }
      request.start()
      request.postMessage('ready')
    })
  `, active)
  await Promise.race([sent, timed])
  assert.deepEqual(Array.from(result), [42, 1, true, 7n])
  assert.equal(active.request, attached)
  const closed = new Promise(resolve => request.port2.once('close', resolve))
  vm.runInContext('request.close()', active)
  await Promise.race([closed, timed])
  assert.equal(vm.runInContext('offset + 2', active), 42)
  assert.equal(active.request, attached)
} finally {
  clearTimeout(timer)
  attached.close()
  request.port2.close()
}
'ok'
