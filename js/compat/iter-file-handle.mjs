import { streamIteratorFlag } from './protocol.mjs'
import { includeMemberEvidence } from './declaration-evidence.mjs'

async function handleIteration(require, enabled, sync) {
  const assert = require('node:assert/strict')
  const io = require('node:fs/promises')
  const name = 'iteration.txt'
  const handle = await io.open(name, 'r+')
  try {
    for (const key of ['pull', 'pullSync', 'writer']) {
      const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(handle), key)
      if (!enabled) {
        assert.equal(descriptor, undefined)
        continue
      }
      assert.equal(typeof descriptor.value, 'function')
      assert.equal(descriptor.value.length, 0)
      assert.ok(descriptor.enumerable && descriptor.configurable && descriptor.writable)
    }
    if (!enabled) return 'ok'
    const api = require('node:stream/iter')
    if (sync) {
      const source = handle.pullSync({ start: 2, chunkSize: 2, limit: 5 })
      assert.throws(() => handle.writer(), { code: 'ERR_INVALID_STATE' })
      assert.equal(api.textSync(source), 'cdefg')
      const writer = handle.writer({ start: 3, chunkSize: 3, limit: 4, autoClose: true })
      assert.equal(writer.writeSync('large'), false)
      assert.equal(writer.writeSync('中'), true)
      assert.equal(writer.writevSync(['x', 'y']), false)
      assert.equal(writer.writevSync(['!']), true)
      assert.equal(writer.endSync(), 4)
      assert.equal(handle.fd, -1)
      assert.equal(await io.readFile(name, 'utf8'), 'abc中!hij')
      return 'ok'
    }

    // 读取窗口以字节计量，定位读取不能移动当前文件偏移。
    assert.throws(() => handle.pull({ chunkSize: 0 }), { code: 'ERR_OUT_OF_RANGE' })
    const source = handle.pull({ start: 2, chunkSize: 2, limit: 5 })
    assert.throws(() => handle.writer(), { code: 'ERR_INVALID_STATE' })
    assert.throws(() => handle.readableWebStream(), { code: 'ERR_INVALID_STATE' })
    const records = []
    for await (const batch of source) records.push(batch.map(buffer => buffer.toString()))
    assert.deepEqual(records, [['cd'], ['ef'], ['g']])
    const first = Buffer.alloc(1)
    assert.equal((await handle.read(first, 0, 1, null)).bytesRead, 1)
    assert.equal(first.toString(), 'a')
    const upper = batch => batch && batch.map(bytes => Buffer.from(bytes.toString().toUpperCase()))
    assert.equal(await api.text(handle.pull(upper, { limit: 3, chunkSize: 2 })), 'BCD')
    const reason = new Error('interrupted')
    const signal = AbortSignal.abort(reason)
    await assert.rejects(api.bytes(handle.pull({ signal })), error => error === reason)
    const writer = handle.writer({ start: 1, limit: 6, chunkSize: 1 })
    assert.throws(() => handle.pull(), { code: 'ERR_INVALID_STATE' })
    await assert.rejects(writer.write('unused', { signal }), error => error === reason)
    assert.equal(writer.writeSync('large'), false)
    await writer.write('XYZ')
    await writer.writev(['Q', Uint8Array.of(49, 50)])
    await assert.rejects(writer.write('!'), { code: 'ERR_OUT_OF_RANGE' })
    assert.equal(await writer.end(), 6)
    assert.equal(await writer.end(), 6)
    await assert.rejects(writer.write('x'), { code: 'ERR_INVALID_STATE' })
    assert.equal(await io.readFile(name, 'utf8'), 'aXYZQ12hij')
    const second = handle.writer()
    second.fail(reason)
    await assert.rejects(second.end(), error => error === reason)
    const final = handle.pull({ start: 0, chunkSize: 3, autoClose: true })
    for await (const [data] of final) {
      assert.equal(data.toString(), 'aXY')
      break
    }
    assert.equal(handle.fd, -1)
    assert.throws(() => handle.writer(), { code: 'ERR_INVALID_STATE' })
  } finally {
    await handle.close()
  }
  return 'ok'
}

// 直接消费者在授权目录中从句柄逐块转接。定位读取后下一次读取仍看到文件的实时改动。
const directReads = `
  const assert = require('node:assert/strict')
  const io = require('node:fs/promises')
  const { textSync: decode, bytesSync, Stream } = require('node:stream/iter')
  const api = require('stream/iter')
  const input = await io.open('iteration.txt', 'r+')
  try {
    const trace = []
    const options = {
      get start() {
        trace.push('start')
        return 1
      },
      get limit() {
        trace.push('length')
        return 4
      },
      chunkSize: 2,
    }
    const value = decode(input.pullSync(options), {
      get signal() { throw Error('Unexpected async signal lookup') },
    })
    assert.equal(value, 'bcde')
    assert.deepEqual(trace, ['start', 'length'])
    await input.write('ABC', 2)
    assert.equal(Buffer.from(bytesSync(input.pullSync({ start: 2, limit: 3 }))).toString(), 'ABC')
    const pieces = api.arraySync(input.pullSync({ start: 1, limit: 4, chunkSize: 2 }))
    assert.deepEqual(pieces.map(piece => piece.toString()), ['bA', 'BC'])
    const buffer = Stream.arrayBufferSync(input.pullSync({ start: 8 }))
    assert.equal(Buffer.from(buffer).toString(), 'ij')
    assert.throws(() => api.textSync(input.pullSync({ chunkSize: 0 })), { code: 'ERR_OUT_OF_RANGE' })
    const failure = new Error('stop')
    assert.throws(() => decode(input.pullSync({ get start() { throw failure } })), error => error === failure)
    assert.equal(api.textSync(input.pullSync({ start: 2, limit: 3, autoClose: true })), 'ABC')
    assert.equal(input.fd, -1)
  } finally {
    await input.close()
  }
  return 'ok'
`

// 文件句柄由 open 返回，不向 fs/promises 虚构构造器导出。
export function iterFileHandleCases() {
  const cases = []
  for (const mode of ['memory', 'files']) {
    const direct = 'behavior/iter-file-consumers-' + mode
    cases.push({
      id: direct, filename: direct + '.cjs', category: 'behavior', mode, flags: [streamIteratorFlag],
      modules: ['node:fs/promises', 'node:stream/iter'], apis: ['node:fs/promises.open'],
      fixtures: [{ path: 'iteration.txt', base64: Buffer.from('abcdefghij').toString('base64') }],
      source: directReads,
    })
    for (const branch of ['disabled', 'async', 'sync']) {
      if (branch === 'sync' && mode !== 'memory') continue
      const id = 'behavior/iter-file-' + branch + '-' + mode
      const enabled = branch !== 'disabled'
      cases.push({
        id, filename: id + '.cjs', category: 'behavior', mode,
        modules: enabled ? ['node:fs/promises', 'node:stream/iter'] : ['node:fs/promises'],
        apis: ['node:fs/promises.open'], flags: enabled ? [streamIteratorFlag] : [],
        fixtures: [{ path: 'iteration.txt', base64: Buffer.from('abcdefghij').toString('base64') }],
        source: 'return await (' + handleIteration.toString() + ')(require, ' + enabled + ', ' + (branch === 'sync') + ')',
      })
    }
  }
  return cases.map(includeMemberEvidence)
}
