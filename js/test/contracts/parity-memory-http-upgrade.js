const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const folder = fs.mkdtempSync('upgrade-')
const file = folder + '/server.sock'

// 同一块里的首帧与后续字节分别交付。升级后由新协议接管，关闭 HTTP 连接不能中断它。
async function run(method, event) {
  const server = http.createServer({ shouldUpgradeCallback: req => req.url === '/accept' }, (req, res) => {
    assert.equal(req.upgrade, false)
    res.setHeader('Connection', 'close')
    res.end('ordinary')
  })
  server.on(event, (req, peer, head) => {
    assert.equal(req.method, method)
    assert.equal(req.complete, true)
    assert.equal(req.upgrade, true)
    assert.equal(req.socket, peer)
    assert.equal(head.toString(), 'first')
    server.closeAllConnections()
    peer.once('data', data => peer.end('echo:' + data))
    peer.write('ready')
  })
  server.listen(file)
  await once(server, 'listening')
  try {
    for (const path of method === 'GET' ? ['/decline', '/accept'] : ['localhost:80']) {
      const client = net.connect(file)
      const closed = once(client, 'close')
      let text = ''
      client.on('data', data => {
        text += data
        if (text === 'ready') client.write('second')
      })
      const fields = method === 'GET' ? 'Connection: Upgrade\r\nUpgrade: demo\r\n' : ''
      const first = path === '/decline' ? '' : 'first'
      client.write(method + ' ' + path + ' HTTP/1.1\r\nHost: localhost\r\n' + fields + '\r\n' + first)
      await closed
      if (path === '/decline') assert.ok(text.includes('ordinary'))
      else assert.equal(text, 'readyecho:second')
    }
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

try {
  await run('GET', 'upgrade')
  await run('CONNECT', 'connect')
} finally {
  fs.rmSync(folder, { recursive: true, force: true })
}
'ok'
