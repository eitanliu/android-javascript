// 原生只执行用例独占目录中的自有脚本。Android 通过同名模块启动独立脚本会话，不继承文件或命令权限。
function sample(name, source, verificationTypes, script) {
  const id = 'integration/fork-' + name
  const apis = Object.keys(verificationTypes)
  const item = {
    id, filename: id + '.js', category: 'integration', source,
    apis, verifiedApis: apis, verificationTypes,
    modules: [...new Set(apis.map(path => path.split('.')[0]))],
  }
  if (script) {
    item.mode = 'fork'
    item.verifiedBranches = name === 'cluster'
      ? { 'node:cluster.fork': 'fork-ipc', 'node:cluster.Worker.prototype.disconnect': 'connected-ipc' }
      : { 'node:child_process.fork': name === 'tail' ? 'fork-tail' : 'fork-ipc' }
    item.fixtures = [{ path: name + '.cjs', base64: Buffer.from(script).toString('base64') }]
    // 仅记录该脚本作为 IPC 子会话实际使用的 process 入口，父进程的 ChildProcess 另计。
    if (name === 'child' || name === 'advanced') {
      item.sourceVerificationTypes = name === 'child' ? {
        'node:process.channel': 'value', 'node:process.channel.ref': 'call', 'node:process.channel.unref': 'call',
        'node:process.connected': 'value', 'node:process.send': 'call',
      } : {
        'node:process.connected': 'value', 'node:process.disconnect': 'call',
      }
      item.apis = [...apis, ...Object.keys(item.sourceVerificationTypes)]
      item.modules.push('node:process')
    }
  } else item.denyChildren = true
  // 父端的通道属于 ChildProcess 实例，与子脚本的 process.channel 分开登记。
  if (name === 'child') {
    const receiver = {
      'node:child_process.ChildProcess.prototype.channel': 'value',
      'node:child_process.ChildProcess.prototype.channel.unref': 'call',
      'node:child_process.ChildProcess.prototype.channel.ref': 'call',
      'node:child_process.ChildProcess.prototype.connected': 'value',
      'node:child_process.ChildProcess.prototype.send': 'call',
      'node:child_process.ChildProcess.prototype.disconnect': 'call',
      'node:child_process.ChildProcess.prototype.stdio': 'value',
      'node:child_process.ChildProcess.prototype.stdin': 'value',
      'node:child_process.ChildProcess.prototype.stdout': 'value',
      'node:child_process.ChildProcess.prototype.stderr': 'value',
    }
    item.sourceVerificationTypes = { ...item.sourceVerificationTypes, ...receiver }
    item.apis = [...item.apis, ...Object.keys(receiver)]
  }
  if (name === 'cluster') {
    // 子脚本通过 cluster.worker 回传 id。父端检查 ESM 默认导出与实际 Worker 字段。
    item.sourceVerificationTypes = {
      'node:cluster.default': 'value',
      'node:cluster.worker': 'value',
      'node:cluster.Worker.prototype.id': 'value',
      'node:cluster.Worker.prototype.process': 'value',
      'node:cluster.Worker.prototype.exitedAfterDisconnect': 'value',
    }
    item.apis = [...apis, ...Object.keys(item.sourceVerificationTypes)]
  }
  return item
}

const child = `
  const assert = require('node:assert/strict')
  assert.equal(process.connected, true)
  const channel = process.channel
  assert.equal(channel.unref(), undefined)
  assert.equal(channel.ref(), undefined)
  assert.equal(channel, process.channel)
  process.on('message', value => {
    assert.equal(process.send({ kind: 'reply', value, connected: process.connected }), true)
  })
  process.send({ kind: 'ready', arg: process.argv[2], environment: process.env.FORK_TEST })
`

const advanced = `
  const assert = require('node:assert/strict')
  // 保持独立的输入管道，父端确认收到断开事件后再用 EOF 允许退出。
  // 否则原生 IPC 与进程退出是两个独立通知源，退出可能先于 disconnect 到达。
  process.stdin.resume()
  process.once('message', message => {
    process.send({ data: message.data, big: message.big + 1n, bytes: message.bytes }, error => {
      if (error) throw error
      assert.equal(process.connected, true)
      assert.equal(process.disconnect(), undefined)
      assert.equal(process.connected, false)
    })
  })
`

const finalMessages = `
  process.send({ position: 'first', argument: process.argv[2] })
  process.send({ position: 'last', argument: process.env.FORK_TEST })
  process.disconnect()
  process.exit(7)
`

const clustered = `
  const cluster = require('node:cluster')
  const worker = cluster.worker
  worker.on('message', value => {
    worker.send({ kind: 'reply', value, connected: worker.isConnected() })
  })
  process.send({
    kind: 'ready', id: worker.id, worker: cluster.isWorker, primary: cluster.isPrimary,
    environment: process.env.FORK_TEST, arg: process.argv[2],
  })
`

export function forkCases() {
  return [
    sample('tail', `
      const assert = require('node:assert/strict')
      const { once } = require('node:events')
      const { fork } = require('node:child_process')
      const child = fork('./tail.cjs', ['ping'], {
        execArgv: [], silent: true, cwd: process.cwd(), env: { FORK_TEST: 'tail' },
      })
      const messages = []
      child.on('message', value => messages.push(value))
      const [exit] = await Promise.all([once(child, 'exit'), once(child, 'disconnect')])
      assert.deepEqual(exit, [7, null])
      assert.deepEqual(messages, [
        { position: 'first', argument: 'ping' },
        { position: 'last', argument: 'tail' },
      ])
      assert.equal(child.connected, false)
      return [messages.length, child.exitCode]
    `, { 'node:child_process.fork': 'call' }, finalMessages),
    sample('child', `
      const assert = require('node:assert/strict')
      const { once } = require('node:events')
      const { fork, ChildProcess } = require('node:child_process')
      const child = fork('./child.cjs', ['ping'], {
        execArgv: [], silent: true, cwd: process.cwd(), env: { FORK_TEST: 'child' },
      })
      assert.ok(child instanceof ChildProcess)
      assert.equal(child.connected, true)
      assert.equal(child.unref(), undefined)
      assert.equal(child.ref(), undefined)
      const channel = child.channel
      assert.equal(channel.unref(), undefined)
      assert.equal(channel.ref(), undefined)
      assert.equal(child.channel, channel)
      assert.equal(child.stdio.length, 4)
      assert.equal(child.stdio[0], child.stdin)
      assert.equal(child.stdio[1], child.stdout)
      assert.equal(child.stdio[2], child.stderr)
      assert.equal(child.stdio[3], null)
      assert.equal(child.stdin.writable, true)
      assert.equal(child.stdout.readable, true)
      assert.equal(child.stderr.readable, true)
      const trace = []
      // 父端主动断开 IPC 时，Node 24 不保证再收到 close，以 exit 作为此路径的终点。
      for (const event of ['spawn', 'message', 'disconnect', 'exit']) {
        child.on(event, () => trace.push(event))
      }
      const exited = once(child, 'exit')
      const [ready] = await once(child, 'message')
      assert.deepEqual(ready, { kind: 'ready', arg: 'ping', environment: 'child' })
      const pending = once(child, 'message')
      const value = { text: '你好', nested: [true, null, 3] }
      const sent = new Promise((resolve, reject) => {
        assert.equal(child.send(value, error => error ? reject(error) : resolve()), true)
      })
      const [reply] = await pending
      await sent
      assert.deepEqual(reply, { kind: 'reply', value, connected: true })
      assert.equal(child.disconnect(), undefined)
      assert.equal(child.connected, false)
      assert.deepEqual(await exited, [0, null])
      assert.equal(child.channel, null)
      assert.deepEqual(trace, ['spawn', 'message', 'message', 'disconnect', 'exit'])
      return trace.join(',')
    `, {
      'node:child_process.fork': 'call',
      'node:child_process.ChildProcess': 'value',
      'node:child_process.ChildProcess.prototype.unref': 'call',
      'node:child_process.ChildProcess.prototype.ref': 'call',
    }, child),
    sample('advanced', `
      const assert = require('node:assert/strict')
      const { once } = require('node:events')
      const { fork } = require('node:child_process')
      const child = fork('./advanced.cjs', [], {
        serialization: 'advanced', execArgv: [], silent: true, cwd: process.cwd(),
        env: { FORK_TEST: 'advanced' },
      })
      const trace = []
      for (const event of ['message', 'disconnect', 'exit', 'close']) {
        child.on(event, () => trace.push(event))
      }
      const closed = once(child, 'close')
      const disconnected = once(child, 'disconnect')
      const pending = once(child, 'message')
      const data = new Map([['count', 2]])
      const bytes = Uint8Array.of(0, 128, 255)
      const big = 9007199254740993n
      assert.equal(child.send({ data, bytes, big }), true)
      const [reply] = await pending
      assert.ok(reply.data instanceof Map)
      assert.deepEqual(reply.data, data)
      assert.ok(reply.bytes instanceof Uint8Array)
      assert.deepEqual(reply.bytes, bytes)
      assert.equal(reply.big, big + 1n)
      await disconnected
      assert.equal(child.connected, false)
      assert.equal(child.exitCode, null)
      child.stdin.end()
      assert.deepEqual(await closed, [0, null])
      assert.deepEqual(trace, ['message', 'disconnect', 'exit', 'close'])
      return 'advanced'
    `, { 'node:child_process.fork': 'call' }, advanced),
    sample('cluster', `
      const assert = require('node:assert/strict')
      const { once } = require('node:events')
      const cluster = require('node:cluster')
      // 对照 ESM 命名空间中的默认导出，CommonJS 原件上无需增加 default 字段。
      const namespace = await import('node:cluster')
      assert.equal(namespace.default, cluster)
      const trace = []
      const owners = []
      for (const event of ['fork', 'online', 'message', 'disconnect', 'exit']) {
        cluster.on(event, worker => { trace.push(event); owners.push(worker) })
      }
      cluster.setupPrimary({ exec: './cluster.cjs', args: ['ping'], cwd: process.cwd(), execArgv: [], silent: true })
      const worker = cluster.fork({ FORK_TEST: 'cluster' })
      assert.ok(worker instanceof cluster.Worker)
      assert.ok(worker instanceof namespace.default.Worker)
      assert.ok(worker.process instanceof require('node:child_process').ChildProcess)
      assert.equal(worker.process.connected, true)
      assert.ok(Number.isInteger(worker.id) && worker.id > 0)
      assert.equal(worker.exitedAfterDisconnect, undefined)
      assert.equal(cluster.workers[worker.id], worker)
      assert.equal(worker.isConnected(), true)
      assert.equal(worker.isDead(), false)
      const exited = once(worker, 'exit')
      const [ready] = await once(worker, 'message')
      assert.deepEqual(ready, {
        kind: 'ready', id: worker.id, worker: true, primary: false, environment: 'cluster', arg: 'ping',
      })
      assert.equal(worker.state, 'online')
      const pending = once(worker, 'message')
      assert.equal(worker.send('payload'), true)
      const [reply] = await pending
      assert.deepEqual(reply, { kind: 'reply', value: 'payload', connected: true })
      const disconnected = once(worker, 'disconnect')
      assert.equal(worker.disconnect(), worker)
      await disconnected
      assert.equal(worker.isConnected(), false)
      assert.deepEqual(await exited, [0, null])
      assert.equal(worker.state, 'dead')
      assert.equal(worker.process.connected, false)
      assert.equal(worker.process.exitCode, 0)
      assert.equal(worker.exitedAfterDisconnect, true)
      assert.equal(worker.isDead(), true)
      assert.equal(cluster.workers[worker.id], undefined)
      assert.deepEqual(trace, ['fork', 'online', 'message', 'message', 'disconnect', 'exit'])
      assert.ok(owners.every(owner => owner === worker))
      return trace.join(',')
    `, {
      'node:cluster.setupPrimary': 'call',
      'node:cluster.fork': 'call',
      'node:cluster.Worker': 'value',
      'node:child_process.ChildProcess': 'value',
      'node:cluster.Worker.prototype.send': 'call',
      'node:cluster.Worker.prototype.disconnect': 'call',
      'node:cluster.Worker.prototype.isConnected': 'call',
      'node:cluster.Worker.prototype.isDead': 'call',
      'node:cluster.workers': 'value',
    }, clustered),
    sample('denied', `
      const assert = require('node:assert/strict')
      const cluster = require('node:cluster')
      const denied = { code: 'ERR_ACCESS_DENIED', permission: 'ChildProcess' }
      const options = { execArgv: [], silent: true }
      assert.throws(() => require('node:child_process').fork('./denied.cjs', [], options), denied)
      cluster.setupPrimary({ ...options, exec: './denied.cjs', args: [] })
      assert.throws(() => cluster.fork(), denied)
      assert.deepEqual(Object.keys(cluster.workers), [])
      return 'denied'
    `, {
      'node:child_process.fork': 'error',
      'node:cluster.fork': 'error',
    }),
  ]
}
