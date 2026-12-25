const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const cluster = require('node:cluster')

// 主进程初始状态不应创建工作进程或提前填充配置。
assert.equal(cluster, require('cluster'))
assert.ok(cluster instanceof EventEmitter)
assert.equal(cluster.isPrimary, true)
assert.equal(cluster.isMaster, cluster.isPrimary)
assert.equal(cluster.isWorker, false)
assert.equal(cluster.worker, undefined)
assert.deepEqual(cluster.workers, {})
assert.deepEqual(cluster.settings, {})
assert.equal(cluster.setupMaster, cluster.setupPrimary)
assert.equal(cluster.SCHED_NONE, 1)
assert.equal(cluster.SCHED_RR, 2)
assert.equal(cluster.schedulingPolicy, process.env.NODE_CLUSTER_SCHED_POLICY === 'none' ? 1 : 2)
const detached = new cluster.Worker()
assert.ok(detached instanceof EventEmitter)
assert.equal(detached.state, 'none')
assert.equal(detached.id, 0)
assert.equal(detached.process, undefined)
assert.throws(() => detached.isConnected(), TypeError)

// 配置按调用合并。每次 setup 事件携带当次的对象，不会因下一次配置而改变。
const seen = []
cluster.on('setup', value => seen.push(value))
cluster.schedulingPolicy = cluster.SCHED_NONE
assert.equal(cluster.setupPrimary(), undefined)
const defaults = cluster.settings
assert.deepEqual(defaults, {
  args: process.argv.slice(2), exec: process.argv[1], execArgv: process.execArgv, silent: false,
})
const profile = ['--prof']
cluster.setupMaster({ exec: 'example.cjs', args: ['first'], execArgv: profile, silent: true })
const first = cluster.settings
assert.deepEqual(profile, ['--prof'])
assert.deepEqual(first.execArgv, ['--prof', '--logfile=v8-%p.log'])
const flags = ['--prof', '--logfile=chosen.log']
cluster.setupPrimary({ execArgv: flags, serialization: 'advanced' })
const second = cluster.settings
assert.notEqual(first, second)
assert.equal(second.execArgv, flags)
assert.equal(second.args, first.args)
assert.equal(second.exec, first.exec)
assert.equal(second.silent, true)
assert.equal(second.serialization, 'advanced')
assert.throws(() => cluster.setupPrimary({ execArgv: null }), TypeError)
assert.equal(cluster.settings, second)
assert.equal(seen.length, 0)
await new Promise(resolve => process.nextTick(resolve))
assert.equal(seen.length, 3)
assert.equal(seen[0], defaults)
assert.equal(seen[1], first)
assert.equal(seen[2], second)

// 空集群并发关闭合并到首轮内部通知，不向公共监听器伪造 worker 的 disconnect。
const order = []
cluster.on('disconnect', () => order.push('public'))
assert.equal(cluster.disconnect(() => order.push('first')), undefined)
process.nextTick(() => order.push('tick'))
cluster.disconnect(() => order.push('second'))
assert.deepEqual(order, [])
await new Promise(resolve => setImmediate(resolve))
assert.deepEqual(order, ['first', 'second', 'tick'])
assert.deepEqual(cluster.workers, {})
'ok'
