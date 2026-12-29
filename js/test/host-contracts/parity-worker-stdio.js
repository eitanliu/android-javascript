const assert = require('node:assert/strict')
const { once } = require('node:events')
const { buffer } = require('node:stream/consumers')
const { Readable, Writable } = require('node:stream')
const { Worker } = require('node:worker_threads')

// 混合二进制、文本和正常用户消息。子端观察 EOF 后输出，验证标准流没有占用消息通道。
const child = new Worker(`
  const { parentPort } = require('node:worker_threads')
  for (const name of ['stdin', 'stdout', 'stderr']) {
    require('node:assert/strict').equal('fd' in process[name], false)
  }
  const chunks = []
  let input
  let packet
  function respond() {
    if (!packet || !input) return
    process.stdout.write(input)
    console.log('完成')
    process.stderr.write(Buffer.from([255, 0, 128]))
    console.error('诊断')
    parentPort.postMessage({ event: 'stdout', data: packet, bytes: input.length })
  }
  parentPort.once('message', value => {
    packet = value
    respond()
  })
  process.stdin.on('data', chunk => chunks.push(chunk))
  process.stdin.on('end', () => {
    input = Buffer.concat(chunks)
    respond()
  })
`, { eval: true, stdin: true, stdout: true, stderr: true })
try {
  assert.ok(child.stdin instanceof Writable)
  assert.ok(child.stdout instanceof Readable)
  assert.ok(child.stderr instanceof Readable)
  const result = once(child, 'message')
  const exit = once(child, 'exit')
  const out = buffer(child.stdout)
  const err = buffer(child.stderr)
  const input = Buffer.from([1, 0, 128, 255, 2]).subarray(1, 4)
  const expected = Buffer.concat([input, Buffer.from('输入')])
  child.postMessage('message')
  child.stdin.write(input)
  child.stdin.write(Buffer.alloc(0))
  child.stdin.end('输入')
  const [message] = await result
  assert.deepEqual(message, { event: 'stdout', data: 'message', bytes: expected.length })
  assert.deepEqual(await out, Buffer.concat([expected, Buffer.from('完成\n')]))
  assert.deepEqual(await err, Buffer.concat([Buffer.from([255, 0, 128]), Buffer.from('诊断\n')]))
  assert.deepEqual(await exit, [0])
  assert.equal(child.stdin.writableEnded, true)
} finally {
  await child.terminate()
}

// 默认不传入标准输入，首读返回 EOF。默认输出转发到父流且不能结束父流。
const observed = []
const restore = []
let forwarded
try {
  for (const name of ['stdout', 'stderr']) {
    const target = process[name]
    const descriptor = Object.getOwnPropertyDescriptor(target, 'write')
    restore.push(() => {
      if (descriptor) Object.defineProperty(target, 'write', descriptor)
      else delete target.write
    })
    target.write = (chunk, encoding, callback) => {
      observed.push([name, chunk.toString()])
      const done = typeof encoding === 'function' ? encoding : callback
      if (done) process.nextTick(done)
      return true
    }
  }
  forwarded = new Worker(`
    process.stdin.on('end', () => {
      console.log('forwarded')
      console.error('warning')
    })
    process.stdin.resume()
  `, { eval: true })
  assert.equal(forwarded.stdin, null)
  assert.deepEqual(await once(forwarded, 'exit'), [0])
} finally {
  for (const undo of restore) undo()
  await forwarded?.terminate()
}
assert.deepEqual(observed.sort(), [['stderr', 'warning\n'], ['stdout', 'forwarded\n']])
assert.equal(process.stdout.writableEnded, false)
assert.equal(process.stderr.writableEnded, false)

// 连续写入后显式退出，尾部尚未收到宿主回包的块也要按顺序交给父会话。
const early = new Worker(`
  for (let i = 0; i < 120; i++) process.stdout.write(Buffer.alloc(1024, i))
  process.exit(0)
`, { eval: true, stdout: true })
try {
  const out = buffer(early.stdout)
  assert.deepEqual(await once(early, 'exit'), [0])
  const bytes = await out
  assert.equal(bytes.length, 120 * 1024)
  for (let i = 0; i < 120; i++) {
    assert.ok(bytes.subarray(i * 1024, (i + 1) * 1024).equals(Buffer.alloc(1024, i)))
  }
} finally {
  await early.terminate()
}

// 终止等待标准输入的线程时，输出流都能完成读取。
const waiting = new Worker(`
  process.stdin.resume()
  require('node:worker_threads').parentPort.postMessage('ready')
`, { eval: true, stdin: true, stdout: true, stderr: true })
try {
  const out = buffer(waiting.stdout)
  const err = buffer(waiting.stderr)
  assert.deepEqual(await once(waiting, 'message'), ['ready'])
  assert.equal(await waiting.terminate(), 1)
  assert.equal((await out).length, 0)
  assert.equal((await err).length, 0)
} finally {
  await waiting.terminate()
}
'ok'
