const assert = require('node:assert/strict')
const fs = require('node:fs')
const { pathToFileURL } = require('node:url')
const { openAsBlob, promises: io } = fs
const file = '附件.bin'
const data = Buffer.alloc(150000, 65)
data.set([0, 255, 13, 10], 65534)
await io.writeFile(file, data)
const invalid = { code: 'ERR_INVALID_ARG_TYPE' }
assert.throws(() => openAsBlob(null), invalid)
assert.throws(() => openAsBlob(file, { type: 12 }), invalid)
assert.throws(() => openAsBlob(file, null), invalid)
assert.throws(() => openAsBlob(file + '\0'), { code: 'ERR_INVALID_ARG_VALUE' })

// 输入支持文件 URL 和 Buffer。跨块切片与组装文件只保留相应范围，读取同一对象可重复进行。
const blob = await openAsBlob(pathToFileURL(file), { type: 'Application/Octet-Stream' })
assert.ok(blob instanceof Blob)
assert.equal(blob.size, data.length)
assert.equal(blob.type, 'Application/Octet-Stream')
assert.deepEqual([...await (await openAsBlob(new TextEncoder().encode(file))).slice(65534, 65538).bytes()], [0, 255, 13, 10])
assert.throws(() => structuredClone(blob), { code: 'ERR_INVALID_STATE' })
const part = blob.slice(65534, 65538)
assert.deepEqual([...await part.bytes()], [0, 255, 13, 10])
const composite = new File(['前', part, '后'], 'combined.bin')
const expected = Buffer.concat([Buffer.from('前'), data.subarray(65534, 65538), Buffer.from('后')])
assert.deepEqual(Buffer.from(await composite.bytes()), expected)
assert.deepEqual([...await composite.slice(3, -3).bytes()], [0, 255, 13, 10])
assert.deepEqual(Buffer.from(await blob.arrayBuffer()), data)
const sizes = []
for await (const chunk of blob.stream()) sizes.push(chunk.length)
assert.deepEqual(sizes, [65536, 65536, 18928])
const reader = blob.stream().getReader()
assert.equal((await reader.read()).value.length, 65536)
await reader.cancel()
assert.equal((await reader.read()).done, true)
const address = URL.createObjectURL(blob)
try {
  assert.equal(require('node:buffer').resolveObjectURL(address).type, blob.type)
  const response = await fetch(address, { headers: { range: 'bytes=65534-65537' } })
  assert.equal(response.status, 206)
  assert.deepEqual([...await response.bytes()], [0, 255, 13, 10])

  // 原生流可能已预读一块，允许交付原有字节。随后的读取必须失败，不能拼入新文件数据。
  const active = blob.stream().getReader()
  assert.equal((await active.read()).value.length, 65536)
  await io.writeFile(file, '其他内容')
  const unreadable = error => error instanceof DOMException && error.name === 'NotReadableError'
  await assert.rejects(async () => {
    let offset = 65536
    for (;;) {
      const { value, done } = await active.read()
      if (done) return
      assert.deepEqual(Buffer.from(value), data.subarray(offset, offset + value.length))
      offset += value.length
    }
  }, unreadable)
  await assert.rejects(blob.text(), unreadable)
  await assert.rejects(part.arrayBuffer(), unreadable)
  await assert.rejects(new Response(composite).bytes(), unreadable)
  await assert.rejects((await fetch(address)).text(), unreadable)
  const latest = await openAsBlob(Buffer.from(file))
  assert.equal(await latest.text(), '其他内容')
  await io.unlink(file)
  await assert.rejects(latest.text(), unreadable)
  await assert.rejects(async () => openAsBlob(file), { code: 'ENOENT' })
  await io.writeFile(file, '')
  const empty = await openAsBlob(file)
  assert.equal(await empty.text(), '')
  await io.writeFile(file, 'x')
  await assert.rejects(empty.text(), unreadable)
} finally {
  URL.revokeObjectURL(address)
}
'ok'
