import EventEmitter from './events'
import { constructorNames } from './properties'
import { forkScript } from './child-process'

const pending = new EventEmitter()
const SCHED_NONE = 1
const SCHED_RR = 2
let owner
let commandsEnabled = false
let initialized = false
let nextId = 0
let sequence = 0

function control(child, fields) {
  if (!child.connected) return
  const seq = sequence++
  child.send({ cmd: 'NODE_CLUSTER', ...fields, seq })
  return seq
}

function removeWorker(worker) {
  delete cluster.workers[worker.id]
  if (!Object.keys(cluster.workers).length) pending.emit('disconnect')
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
    control(this.process, { act: 'disconnect' })
    removeWorker(this)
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
  const id = ++nextId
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
  if (!commandsEnabled) {
    throw Object.assign(new Error('Access to this API has been restricted. Use --allow-child-process to manage permissions.'), {
      code: 'ERR_ACCESS_DENIED', permission: 'ChildProcess', resource: (owner ?? process).execPath,
    })
  }
  const { exec, args, cwd, serialization, silent, windowsHide, execArgv, gid, uid } = cluster.settings
  // 角色编号独立于脚本可控的环境变量。仅进入宿主审核的项目命令入口，不提供系统命令回退。
  const variables = { ...owner.env, ...env }
  delete variables.NODE_UNIQUE_ID
  const child = forkScript(exec, args, {
    cwd, env: variables, serialization, silent, windowsHide, execArgv: [...execArgv], stdio, gid, uid,
  }, id)
  const worker = new Worker({ id, process: child })
  worker.on('message', (message, handle) => cluster.emit('message', worker, message, handle))
  child.on('internalMessage', message => {
    if (message?.cmd !== 'NODE_CLUSTER') return
    if (message.act === 'online' && worker.state === 'none') {
      worker.state = 'online'
      worker.emit('online')
      cluster.emit('online', worker)
    } else if (message.act === 'exitedAfterDisconnect') {
      worker.exitedAfterDisconnect = true
      control(child, { ack: message.seq })
    }
  })
  child.once('disconnect', () => {
    if (worker.isDead()) removeWorker(worker)
    worker.exitedAfterDisconnect = !!worker.exitedAfterDisconnect
    worker.state = 'disconnected'
    worker.emit('disconnect')
    cluster.emit('disconnect', worker)
  })
  child.once('exit', (code, signal) => {
    if (!worker.isConnected()) removeWorker(worker)
    worker.exitedAfterDisconnect = !!worker.exitedAfterDisconnect
    worker.state = 'dead'
    worker.emit('exit', code, signal)
    cluster.emit('exit', worker, code, signal)
  })
  // 启动失败的 ChildProcess 可以只触发 error 和 close，不伪造 exit 事件。
  child.once('close', () => {
    if (cluster.workers[id] === worker) removeWorker(worker)
  })
  cluster.workers[id] = worker
  owner.nextTick(() => cluster.emit('fork', worker))
  return worker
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

// 仅由已经建立 IPC 的独立 ScriptCommand 会话调用。子进程只拥有自己的 Worker，不持有主进程的注册表。
export function initializeClusterWorker(runtime, id) {
  if (!Number.isSafeInteger(id) || id < 1 || !runtime.connected) {
    throw Object.assign(new Error('Invalid cluster command channel'), { code: 'ERR_IPC_CHANNEL_CLOSED' })
  }
  owner = runtime
  commandsEnabled = false
  for (const name of ['workers', 'settings', 'SCHED_NONE', 'SCHED_RR', 'schedulingPolicy',
    'setupPrimary', 'setupMaster', 'fork', 'disconnect', 'Worker']) {
    delete cluster[name]
  }
  const worker = new Worker({ id, process: runtime, state: 'online' })
  Object.assign(cluster, { isWorker: true, isMaster: false, isPrimary: false, worker, Worker })
  let confirmation
  function disconnect() {
    if (worker.state !== 'disconnecting' && worker.state !== 'destroying') {
      worker.state = 'disconnecting'
      worker.exitedAfterDisconnect = true
      confirmation = control(runtime, { act: 'exitedAfterDisconnect' })
    }
    return worker
  }
  function destroy() {
    if (worker.state === 'destroying') return
    worker.exitedAfterDisconnect = true
    if (!runtime.connected) return runtime.exit(0)
    worker.state = 'destroying'
    confirmation ??= control(runtime, { act: 'exitedAfterDisconnect' })
  }
  Object.assign(Worker.prototype, { disconnect, destroy })
  runtime.once('disconnect', () => {
    worker.emit('disconnect')
    if (!worker.exitedAfterDisconnect || worker.state === 'destroying') runtime.exit(0)
  })
  runtime.on('internalMessage', message => {
    if (!runtime.connected || message?.cmd !== 'NODE_CLUSTER') return
    if (message.act === 'disconnect') {
      worker.exitedAfterDisconnect = true
      runtime.disconnect()
    } else if (confirmation !== undefined && message.ack === confirmation) {
      confirmation = undefined
      runtime.disconnect()
    }
  })
  control(runtime, { act: 'online' })
}
