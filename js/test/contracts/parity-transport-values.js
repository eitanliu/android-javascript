const assert = require('node:assert/strict')
const { SlowBuffer, Blob, File } = require('node:buffer')
const { ChildProcess, exec, execFile, spawn, fork } = require('node:child_process')
const cluster = require('node:cluster')
const { promisify } = require('node:util')
const { MessageChannel } = require('node:worker_threads')
const { ReadableStream } = require('node:stream/web')

// 静态工厂通过接收者分配 Buffer，检查字节截断、映射及 species 构造出的值。
assert.equal(SlowBuffer.BYTES_PER_ELEMENT, 1)
const bytes = SlowBuffer.of(256, -1, 65)
assert.ok(Buffer.isBuffer(bytes))
assert.equal(bytes.toString('hex'), '00ff41')
const mapped = SlowBuffer.from([1, 2, 3], (value, index) => value + index)
assert.ok(Buffer.isBuffer(mapped))
assert.deepEqual([...mapped], [1, 3, 5])
const Allocator = SlowBuffer[Symbol.species]
assert.equal(Allocator, SlowBuffer)
const storage = new Allocator(2)
assert.ok(Buffer.isBuffer(storage))
assert.equal(storage.byteLength, 2)
for (const [object, expected] of [[new Blob(['a']), 'Blob'], [new File(['b'], 'x'), 'File']]) {
  assert.equal(object[Symbol.toStringTag], expected)
  assert.equal(Object.prototype.toString.call(object), '[object ' + expected + ']')
}

// 子进程保持未启动，参数校验在任何权限判断或真实命令之前失败。
const child = new ChildProcess()
assert.equal(child.unref(), undefined)
assert.equal(child.ref(), undefined)
assert.throws(() => child.spawn({ file: null }), { code: 'ERR_INVALID_ARG_TYPE' })
assert.equal(child.pid, undefined)
for (const [fn, name] of [[exec, 'command'], [execFile, 'file']]) {
  const wrapped = fn[promisify.custom]
  assert.throws(() => wrapped(null), {
    name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE',
    message: 'The "' + name + '" argument must be of type string. Received null',
  })
}

// 只传入必定在创建进程前失败的参数。校验失败同步抛错，既不调用回调也不返回被拒绝的 Promise。
const invalidFile = 'fixture-invalid'
const callback = () => assert.fail('Unexpected child callback')
assert.throws(() => spawn(null, ['\0']), { code: 'ERR_INVALID_ARG_TYPE', message: /"file"/ })
assert.throws(() => spawn('', 42), { code: 'ERR_INVALID_ARG_VALUE', message: /'file'/ })
assert.throws(() => spawn(invalidFile, [], null), { code: 'ERR_INVALID_ARG_TYPE', message: /"options"/ })
assert.throws(() => spawn(invalidFile, { timeout: -1, signal: {} }), { code: 'ERR_OUT_OF_RANGE', message: /"timeout"/ })
assert.throws(() => spawn(invalidFile, { uid: '1', gid: false }), { code: 'ERR_INVALID_ARG_TYPE', message: /"options.uid"/ })
assert.throws(() => spawn(invalidFile, { argv0: 'a\0b' }), { code: 'ERR_INVALID_ARG_VALUE', message: /'options.argv0'/ })
assert.throws(() => spawn(invalidFile, { killSignal: 'NOT_A_SIGNAL' }), { code: 'ERR_UNKNOWN_SIGNAL' })
assert.throws(() => execFile(invalidFile, [], false, 1), { code: 'ERR_INVALID_ARG_TYPE', message: /"options"/ })
assert.throws(() => execFile(invalidFile, [], { cwd: 0 }, 1), { code: 'ERR_INVALID_ARG_TYPE', message: /"callback"/ })
for (const fn of [exec, execFile]) {
  const options = { maxBuffer: -1, cwd: false }
  const error = { code: 'ERR_OUT_OF_RANGE', message: /"options.maxBuffer"/ }
  assert.throws(() => fn(invalidFile, options, callback), error)
  assert.throws(() => promisify(fn)(invalidFile, options), error)
  assert.throws(() => fn(invalidFile, { env: { SAMPLE: 'x\0y' } }), { code: 'ERR_INVALID_ARG_VALUE' })
}
assert.throws(() => fork(invalidFile, { execArgv: ['a\0b'], stdio: ['ignore'] }), {
  code: 'ERR_INVALID_ARG_VALUE', message: /options.execArgv\[0\]/,
})
assert.throws(() => fork(invalidFile, ['a\0b'], { stdio: ['ignore'] }), { code: 'ERR_CHILD_PROCESS_IPC_REQUIRED' })
cluster.setupPrimary({ exec: invalidFile, args: [], execArgv: [], gid: 1.25 })
assert.throws(() => cluster.fork(), { code: 'ERR_INVALID_ARG_TYPE', message: /"options.gid"/ })
assert.deepEqual(cluster.workers, {})

// 不读取应用计数，只验证前次采样值的类型、范围和报错字段。
for (const key of ['cpuUsage', 'threadCpuUsage']) {
  assert.throws(() => process[key]({ user: 's', system: 0 }), {
    name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE',
    message: 'The "prevValue.user" property must be of type number. Received type string (\'s\')',
  })
  assert.throws(() => process[key]({ user: 0, system: -1 }), {
    name: 'RangeError', code: 'ERR_INVALID_ARG_VALUE',
    message: "The property 'prevValue.system' is invalid. Received -1",
  })
}

// 获取读取器不会扰动流，首次读取才改变状态。
const web = new ReadableStream({
  start(controller) {
    controller.enqueue(7)
    controller.close()
  },
})
const disturbed = Symbol.for('nodejs.stream.disturbed')
const reader = web.getReader()
assert.equal(web[disturbed], false)
assert.deepEqual(await reader.read(), { value: 7, done: false })
assert.equal(web[disturbed], true)
reader.releaseLock()

const { port1, port2 } = new MessageChannel()
try {
  const seen = []
  const dropped = event => seen.push(event.data)
  port1.addEventListener('message', dropped)
  port1.removeEventListener('message', dropped)
  assert.equal(port1.hasRef(), false)
  const next = new Promise(resolve => port1.addEventListener('message', resolve, { once: true }))
  port2.postMessage(42)
  assert.equal((await next).data, 42)
  assert.deepEqual(seen, [])
} finally {
  port1.close()
  port2.close()
}
'ok'
