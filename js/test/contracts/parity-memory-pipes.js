const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
const net = require('node:net')
const folder = fs.mkdtempSync('ipc-')
const file = folder + '/first.sock'
const moved = folder + '/next.sock'

// 保留应用自定义的同名字段，确认连接交接和后续读写不经过它们。
function addApplicationFields(socket) {
  for (const key of ['attach', 'operation', 'option', 'touch']) socket[key] = () => assert.fail(key)
}

// 重命名仍指向同一监听端。收发包含空字节的消息，并在半关闭后返回结果。
async function exchange(path, rename) {
  const server = net.createServer({ allowHalfOpen: true }, peer => {
    addApplicationFields(peer)
    const chunks = []
    peer.on('data', data => chunks.push(data))
    peer.on('end', () => peer.end(Buffer.concat(chunks).reverse()))
  })
  server.listen(path)
  await once(server, 'listening')
  try {
    assert.equal(server.address(), path)
    const duplicate = net.createServer()
    duplicate.listen({ path })
    const [failure] = await once(duplicate, 'error')
    assert.equal(failure.code, 'EADDRINUSE')
    if (rename) {
      assert.equal(fs.lstatSync(file).isSocket(), true)
      fs.renameSync(file, moved)
      fs.writeFileSync(file, 'replacement')
      path = moved
    }
    const client = net.connect({ path })
    addApplicationFields(client)
    await once(client, 'connect')
    assert.deepEqual(client.address(), {})
    assert.equal(client.remotePort, undefined)
    const chunks = []
    client.on('data', data => chunks.push(data))
    client.write(Buffer.from([0, 255]))
    client.end('ok')
    await once(client, 'close')
    assert.deepEqual([...Buffer.concat(chunks)], [107, 111, 255, 0])
    assert.equal(client.bytesWritten, 4)
    assert.equal(client.bytesRead, 4)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

try {
  const [missing] = await once(net.connect(file), 'error')
  assert.equal(missing.code, 'ENOENT')
  await exchange(file, true)
  assert.equal(fs.existsSync(file), false)
  const [refused] = await once(net.connect(moved), 'error')
  assert.equal(refused.code, 'ECONNREFUSED')
  await exchange(file, false)
  assert.equal(fs.existsSync(file), false)
  if (['android', 'linux'].includes(process.platform)) {
    await exchange('\0' + folder, false)
    await exchange('\0' + folder, false)
  }
} finally {
  fs.rmSync(folder, { recursive: true, force: true })
}
'ok'
