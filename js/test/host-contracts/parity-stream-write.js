const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = require('node:fs/promises')
const { Readable } = require('node:stream')
const file = '图像.bin'
const source = Uint8Array.of(5, 132, 128, 0, 255, 96)
const check = async hex => assert.equal((await io.readFile(file)).toString('hex'), hex)

// 视图按字节范围写入，不能转成文本或只保留每个元素的低八位。
for (const [view, hex] of [
  [new DataView(source.buffer, 1, 4), '848000ff'],
  [new Uint16Array(source.buffer, 2, 2), '8000ff60'],
]) {
  fs.writeFileSync(file, view)
  await check(hex)
  await new Promise((resolve, reject) => fs.writeFile(file, view, error => error ? reject(error) : resolve()))
  await check(hex)
  await io.writeFile(file, view)
  await check(hex)
  const handle = await io.open(file, 'w')
  try {
    await handle.writeFile(view)
    await check(hex)
  } finally {
    await handle.close()
  }
}

// 路径写入先完成首块才向生成器取下一块，追加不会覆盖现有文件。
async function* pieces() {
  yield source.subarray(1, 3)
  await check('8480')
  yield new DataView(source.buffer, 3, 2)
}
await io.writeFile(file, pieces(), { flush: true })
await io.appendFile(file, new Blob([source.subarray(5)]).stream())
await check('848000ff60')
await io.writeFile(file, Readable.from([Buffer.of(1, 2), '你好']))
await check('0102e4bda0e5a5bd')
await io.writeFile(file, new Set(['f0', '9f', '9880']), 'hex')
await check('f09f9880')
await io.writeFile(file, (await fetch('data:image/png;base64,iVBORw0KGgo=')).body)
await check('89504e470d0a1a0a')

// 句柄的当前偏移和打开模式决定位置，两种入口都不关闭调用方的句柄。
for (const [flag, expected] of [['r+', 'XYab56'], ['a+', '123456XYab']]) {
  await io.writeFile(file, '123456')
  const handle = await io.open(file, flag)
  try {
    await handle.writeFile(['X', 'Y'])
    await io.appendFile(handle, ['a', 'b'])
    assert.equal(await io.readFile(file, 'utf8'), expected)
    assert.ok(handle.fd >= 0)
  } finally {
    await handle.close()
  }
}

// 预先取消不会截断目标。中途取消要关闭输入迭代器，保留已经完成的字节。
for (const op of ['writeFile', 'appendFile']) {
  await io.writeFile(file, 'old')
  await assert.rejects(io[op](file, ['other'], { signal: AbortSignal.abort() }), { code: 'ABORT_ERR' })
  assert.equal(await io.readFile(file, 'utf8'), 'old')
  const controller = new AbortController()
  let closed = false
  async function* partial() {
    try {
      yield 'first'
      controller.abort('stop')
      yield 'unavailable'
    } finally {
      closed = true
    }
  }
  await assert.rejects(io[op](file, partial(), { signal: controller.signal }), error =>
    error.name === 'AbortError' && error.code === 'ABORT_ERR' && error.cause === 'stop')
  assert.equal(closed, true)
  assert.equal(await io.readFile(file, 'utf8'), op === 'appendFile' ? 'oldfirst' : 'first')
}
const invalid = { code: 'ERR_INVALID_ARG_TYPE' }
await assert.rejects(io.writeFile(file, ['x'], { flush: 1 }), invalid)
await assert.rejects(io.writeFile(file, ['x'], 'unknown'), { code: 'ERR_INVALID_ARG_VALUE' })
await assert.rejects(io.writeFile(file, source.buffer), invalid)
await assert.rejects(io.writeFile(file, ['ok', false]), invalid)
assert.equal(await io.readFile(file, 'utf8'), 'ok')
assert.throws(() => fs.writeFile(file, ['abc'], () => {}), invalid)
try {
  fs.writeFileSync(file, ['abc'])
  assert.fail('Synchronous writes should reject iterable input')
} catch (error) {
  assert.equal(error.code, 'ERR_INVALID_ARG_TYPE')
}
const problem = new Error('input stream ended unexpectedly')
async function* broken() {
  yield source.subarray(1, 3)
  throw problem
}
await assert.rejects(io.writeFile(file, broken()), error => error === problem)
await check('8480')
const target = await io.open(file, 'a')
try {
  await assert.rejects(target.appendFile(broken()), error => error === problem)
  await target.writeFile(Buffer.of(1))
  await check('8480848001')
} finally {
  await target.close()
}
'ok'
