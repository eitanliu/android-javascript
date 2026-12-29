import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import { dnsReviewCases, withDnsPair } from '../review-dns.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'

// 首轮 UDP 端口已被占用。下一轮必须等待两端关闭，成功建立后不再重试查询或断言。
test('dnsPairReleasesBothSocketsBeforeRetryingBind', async () => {
  const trace = []
  const mock = (protocol, code) => {
    const socket = new EventEmitter()
    socket.address = () => ({ port: 53777 })
    socket.listen = socket.bind = (port, address) => {
      assert.equal(address, '127.0.0.1')
      assert.equal(port, protocol === 'tcp' ? 0 : 53777)
      trace.push(protocol)
      queueMicrotask(() => code ? socket.emit('error', Object.assign(Error(code), { code })) : socket.emit('listening'))
    }
    socket.close = done => setImmediate(() => {
      trace.push('close-' + protocol)
      done()
    })
    return socket
  }
  const failures = ['EADDRINUSE', undefined, 'EACCES']
  const modules = {
    'node:events': { once },
    'node:net': { createServer: () => mock('tcp') },
    'node:dgram': { createSocket: () => mock('udp', failures.shift()) },
  }
  const run = callback => withDnsPair(name => modules[name], callback)
  const failure = Object.assign(Error('query failed'), { code: 'EADDRINUSE' })
  await assert.rejects(run(() => {
    trace.push('query')
    throw failure
  }), error => error === failure)
  const pair = ['tcp', 'udp']
  const closed = ['close-udp', 'close-tcp']
  assert.deepEqual(trace.splice(0), [...pair, ...closed, ...pair, 'query', ...closed])
  await assert.rejects(run(() => assert.fail('unexpected query')), { code: 'EACCES' })
  assert.deepEqual(trace, [...pair, ...closed])
})

// 全部端口由本机夹具动态分配。取消后可复用解析器，独立的非法参数样本不申请任何网络权限。
test('dnsAndDatagramReviewsRunAgainstLocalFixtures', async () => {
  const samples = dnsReviewCases()
  const rows = await executeSuite(new NodeReferenceAdapter(), samples)
  const results = new Map(rows.map(row => [row.id, row]))
  for (const row of rows) {
    assert.equal(row.status, 'pass', row.id + ' ' + (row.error?.message ?? row.stderr))
    assert.equal(row.stdout, '')
    assert.equal(row.stderr, '')
  }
  for (const name of ['callback', 'namespace', 'promises']) {
    const prefix = 'integration/dns-' + name + '-'
    const expected = results.get(prefix + 'default').value
    assert.equal(results.get(prefix + 'resolver').value, expected)
    assert.deepEqual(JSON.parse(expected).map(record => record.type), ['A', 'AAAA', 'MX', 'TXT'])
    assert.equal(results.get(prefix + 'cancel').value, 'cancelled')
  }
  for (const kind of ['sync', 'async']) {
    assert.deepEqual(JSON.parse(results.get('integration/dgram-' + kind).value), ['00ff2a', '6f6b'])
  }
  assert.deepEqual(JSON.parse(results.get('integration/dns-local-service').value), Array(3).fill(['localhost', 'http']))
  const errors = samples.find(sample => sample.id === 'integration/dns-udp-arguments')
  assert.equal(errors.mode, 'default')
  assert.ok(Object.values(errors.verificationTypes).every(type => type === 'error'))
})
