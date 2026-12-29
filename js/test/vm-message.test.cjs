const assert = require('node:assert/strict')
const { test } = require('node:test')
const vm = require('node:vm')
const { buildSync } = require('esbuild')
const { messageValues } = require('../src/vm-message.js')

// 两端只交换 JSON 字符串；端口替身记录编号解析和提交时机，不涉及宿主端口移交。
function endpoint(create) {
  const port = {}
  let commits = 0
  let obtains = 0
  const codec = create({
    id: value => value === port ? 7 : undefined,
    commit(list) {
      if (list.length !== 1 || list[0] !== port) throw new Error('Unexpected transfer list')
      commits++
    },
    obtain(id) {
      obtains++
      if (id === 7) return port
    },
  })
  return {
    port, globalThis, Error, Object, TypeError, Uint8Array,
    get commits() { return commits },
    get obtains() { return obtains },
    send: (data, list) => JSON.stringify(codec.encode(data, list)),
    receive: text => codec.decode(JSON.parse(text)),
  }
}

function roundTrip(source) {
  const local = endpoint(messageValues)
  const remote = vm.runInNewContext('(' + endpoint.toString() + ')(' + source + ')', {}, {
    contextCodeGeneration: { strings: false, wasm: false },
  })
  const buffer = new ArrayBuffer(12)
  const bytes = new Uint8Array(buffer, 2, 4)
  bytes.set([7, 8, 9, 10])
  const child = { ['__proto__']: { polluted: true }, constructor: 'plain' }
  const input = {
    child, alias: child, bytes, view: new DataView(buffer, 3, 2), buffer,
    data: [undefined, , null, '消息', NaN, -0, Infinity, 2n ** 75n],
    date: new Date(123), pattern: /test/gi, error: new TypeError('failure', { cause: child }),
    map: new Map([[child, local.port]]), set: new Set([local.port, child]),
  }
  input.self = input
  const result = remote.receive(local.send(input, [local.port, buffer]))
  assert.equal(local.commits, 1)
  assert.equal(buffer.detached, true)
  assert.equal(remote.obtains, 1)
  assert.equal(result.ports[0], remote.port)
  assert.equal(result.data.map.get(result.data.child), remote.port)
  assert.equal(result.data.error.constructor, remote.TypeError)
  assert.equal(result.data.bytes.constructor, remote.Uint8Array)
  assert.equal(Object.getPrototypeOf(result.data.child), remote.Object.prototype)
  assert.equal(remote.Object.prototype.polluted, undefined)
  result.data.view.setUint8(0, 42)
  const { data, ports } = local.receive(remote.send(result.data, [remote.port, result.data.buffer]))
  assert.equal(result.data.buffer.detached, true)
  assert.equal(ports[0], local.port)
  assert.equal(data.self, data)
  assert.equal(data.child, data.alias)
  assert.deepEqual(data.child, child)
  assert.deepEqual(data.data, input.data)
  assert.deepEqual(data.date, input.date)
  assert.deepEqual(data.pattern, input.pattern)
  assert.ok(data.error instanceof TypeError)
  assert.equal(data.error.message, 'failure')
  assert.equal(data.error.cause, data.child)
  assert.equal(data.map.get(data.child), local.port)
  assert.ok(data.set.has(local.port) && data.set.has(data.child))
  assert.equal(data.bytes.buffer, data.buffer)
  assert.equal(data.view.buffer, data.buffer)
  assert.deepEqual([data.bytes.byteOffset, data.view.byteOffset, data.view.byteLength], [2, 3, 2])
  assert.deepEqual([...data.bytes], [7, 42, 9, 10])
  assert.throws(() => remote.send(remote.globalThis), error =>
    error instanceof remote.Error && error.constructor.name === 'DOMException' && error.name === 'DataCloneError' && error.code === 25)
}

// 原始函数以源码进入独立上下文，值在各自上下文中创建。
test('vmMessageRoundTrip', () => {
  roundTrip(messageValues.toString())
})

// 使用与运行库一致的压缩目标，检查函数源码不依赖打包器留在外层的变量。
test('vmMessageBundledRoundTrip', () => {
  const bundle = buildSync({
    entryPoints: [require.resolve('../src/vm-message.js')],
    platform: 'neutral', format: 'iife', globalName: 'bridge', target: 'es2020',
    bundle: true, minify: true, write: false,
  })
  const source = vm.runInNewContext(bundle.outputFiles[0].text + '\nbridge.messageValues.toString()')
  roundTrip(source)
})

// 校验失败不得分离缓冲区或提交端口。未验证的引用不能触达端口登记表。
test('vmMessageRejectsBeforeTransfer', () => {
  const local = endpoint(messageValues)
  const buffer = new ArrayBuffer(8)
  const invalid = { name: 'DataCloneError', code: 25 }
  assert.throws(() => local.send(local.port), invalid)
  assert.throws(() => local.send([local.port, () => {}], [local.port, buffer]), invalid)
  assert.throws(() => local.send({}, [local.port, buffer, buffer]), invalid)
  assert.throws(() => local.send({}, [local.port, buffer, Object.create(ArrayBuffer.prototype)]), invalid)
  const detached = new DataView(new ArrayBuffer(1))
  detached.buffer.transfer()
  assert.throws(() => local.send(detached, [local.port, buffer]), invalid)
  assert.equal(local.commits, 0)
  const refused = new Error('Transfer rejected')
  const codec = messageValues({
    id: value => value === local.port ? 7 : undefined,
    commit() {
      throw refused
    },
  })
  assert.throws(() => codec.encode({ buffer, port: local.port }, [buffer, local.port]), error => error === refused)
  assert.equal(buffer.detached, false)
  const packet = { root: ['ref', 0], nodes: [['object', [['__proto__', ['port', 1]]]]], ports: [7] }
  assert.throws(() => local.receive(JSON.stringify(packet)), invalid)
  assert.equal(local.obtains, 0)
})
