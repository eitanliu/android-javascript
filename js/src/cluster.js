import EventEmitter from './events'
import { constructorNames } from './properties'

const pending = new EventEmitter()
const SCHED_NONE = 1
const SCHED_RR = 2
let owner
let commandsEnabled = false
let initialized = false

function unsupported() {
  throw Object.assign(new Error('Cluster IPC and shared server handles are not supported'), {
    code: 'ERR_METHOD_NOT_IMPLEMENTED',
  })
}

// Worker 可包装调用方已经持有的进程对象，单独构造不会派生子进程，也不会加入主进程的工作列表。
function Worker(options) {
  if (!(this instanceof Worker)) return new Worker(options)
  EventEmitter.call(this)
  const input = options && typeof options === 'object' ? options : {}
  this.exitedAfterDisconnect = undefined
  this.state = input.state || 'none'
  this.id = input.id | 0
  if (input.process) {
    this.process = input.process
    this.process.on('error', (error, signal) => this.emit('error', error, signal))
    this.process.on('message', (message, handle) => this.emit('message', message, handle))
  }
}

constructorNames({ Worker })
Object.setPrototypeOf(Worker, EventEmitter)
Object.setPrototypeOf(Worker.prototype, EventEmitter.prototype)
Object.assign(Worker.prototype, {
  kill(...args) {
    this.destroy(...args)
  },
  send(...args) {
    return this.process.send(...args)
  },
  isDead() {
    return this.process.exitCode != null || this.process.signalCode != null
  },
  isConnected() {
    return this.process.connected
  },
  disconnect() {
    this.exitedAfterDisconnect = true
    if (this.isConnected()) unsupported()
    delete cluster.workers[this.id]
    if (!Object.keys(cluster.workers).length) pending.emit('disconnect')
    return this
  },
  destroy(signal) {
    this.process.kill(signal || 'SIGTERM')
  },
})

export const cluster = Object.assign(new EventEmitter(), {
  isWorker: false, isMaster: true, isPrimary: true, Worker,
  workers: {}, settings: {}, SCHED_NONE, SCHED_RR, schedulingPolicy: SCHED_RR,
})

// 调度策略取自首次加载时的环境，后续重新配置不会重读环境变量。
export function configureCluster(process, childProcesses) {
  if (!owner) {
    owner = process
    commandsEnabled = !!childProcesses
    if (process.env.NODE_CLUSTER_SCHED_POLICY === 'none') cluster.schedulingPolicy = SCHED_NONE
  }
  return cluster
}

cluster.setupPrimary = function (options) {
  const runtime = owner ?? process
  const settings = {
    args: runtime.argv.slice(2), exec: runtime.argv[1], execArgv: runtime.execArgv, silent: false,
    ...cluster.settings, ...options,
  }
  const hasOption = prefix => Array.prototype.some.call(settings.execArgv, arg =>
    String.prototype.startsWith.call(arg, prefix))
  if (hasOption('--prof') && !hasOption('--logfile=')) {
    settings.execArgv = [...settings.execArgv, '--logfile=v8-%p.log']
  }
  cluster.settings = settings
  if (!initialized) {
    initialized = true
    const policy = cluster.schedulingPolicy
    if (policy !== SCHED_NONE && policy !== SCHED_RR) {
      throw Object.assign(new Error('Bad cluster.schedulingPolicy: ' + policy +
        '\nThis is caused by either a bug in Node.js or incorrect usage of Node.js internals.' +
        '\nPlease open an issue with this stack trace at https://github.com/nodejs/node/issues\n'), {
        code: 'ERR_INTERNAL_ASSERTION',
      })
    }
  }
  runtime.nextTick(() => cluster.emit('setup', settings))
}
cluster.setupMaster = cluster.setupPrimary

cluster.fork = function (env) {
  cluster.setupPrimary()
  if (cluster.settings.inspectPort === null) {
    throw Object.assign(new RangeError('Port should be >= 0 and < 65536. Received null.'), {
      code: 'ERR_SOCKET_BAD_PORT',
    })
  }
  const { stdio } = cluster.settings
  if (Array.isArray(stdio) && !stdio.includes('ipc')) {
    throw Object.assign(new Error("Forked processes must have an IPC channel, missing value 'ipc' in options.stdio"), {
      code: 'ERR_CHILD_PROCESS_IPC_REQUIRED',
    })
  }
  // 允许执行命令并不提供 Node 的进程间通信通道，不用普通命令替代集群派生。
  if (commandsEnabled) unsupported()
  throw Object.assign(new Error('Access to this API has been restricted. Use --allow-child-process to manage permissions.'), {
    code: 'ERR_ACCESS_DENIED', permission: 'ChildProcess', resource: (owner ?? process).execPath,
  })
}

cluster.disconnect = function (callback) {
  const workers = Object.values(cluster.workers)
  if (!workers.length) (owner ?? process).nextTick(() => pending.emit('disconnect'))
  else {
    for (const worker of workers) {
      if (worker.isConnected()) worker.disconnect()
    }
  }
  if (typeof callback === 'function') pending.once('disconnect', callback)
}
