// 每个 isolate 的引导脚本独立保存连接表。子线程只通过所属 Pipe 送达上一级，不能选择其他 Worker 的目标。
let bridge
let Session
let worker = false
let enabled = false
let serial = 0
let receiving
const connections = new Map()

export const loaderThread = Symbol('ModuleLoader')

export function mainThreadInspector(request, system, Type) {
  bridge = request
  worker = !!system.worker
  enabled = system.worker?.inspector === true
  if (!worker) Session = Type
}

export function isInspectorWorker() {
  return worker
}

function failure(code, message) {
  return Object.assign(new Error(message), { code })
}

function listen() {
  if (receiving || !connections.size) return
  const task = receiving = bridge('worker', ['receive', 'inspector'])
  task.promise.then(packet => {
    if (task !== receiving) return
    receiving = undefined
    const connection = connections.get(packet.channel)
    try {
      connection?.receive(packet)
    } catch (error) {
      process.emitWarning(error)
    }
    listen()
  }, error => {
    if (task !== receiving) return
    receiving = undefined
    for (const connection of [...connections.values()]) connection.failed(error)
  })
}

// 发起连接时先同步核对由宿主写入的授权状态。命令和通知按端口顺序传递，接收等待本身不保持线程存活。
export function connectMainInspector(onEvent, onClosed) {
  if (!worker) throw failure('ERR_INSPECTOR_NOT_WORKER', 'Current thread is not a worker')
  if (!enabled) throw failure('ERR_ACCESS_DENIED', 'Main thread inspection is not authorized for this Worker')
  const channel = ++serial
  const callbacks = new Map()
  let sequence = 0

  function detach() {
    if (!connections.delete(channel)) return false
    callbacks.clear()
    if (!connections.size) {
      receiving?.cancel()
      receiving = undefined
    }
    return true
  }
  function failed(error) {
    if (detach()) onClosed(error)
  }
  function send(action, message) {
    bridge('worker', ['inspector', { channel, action, ...message }]).promise.catch(failed)
  }
  function receive(packet) {
    if (packet.notification) {
      onEvent(packet.notification)
      return
    }
    const error = packet.error && failure(packet.error.code, packet.error.message)
    if (packet.closed) {
      failed(error ?? failure('ERR_INSPECTOR_CLOSED', 'Session was closed'))
      return
    }
    const callback = callbacks.get(packet.id)
    callbacks.delete(packet.id)
    callback?.(error ?? null, packet.result)
  }
  connections.set(channel, { receive, failed })
  send('open')
  listen()
  return {
    post(method, params, callback) {
      if (!connections.has(channel)) throw failure('ERR_INSPECTOR_NOT_CONNECTED', 'Session is not connected')
      const id = ++sequence
      if (callback) callbacks.set(id, callback)
      send('post', { id, method, params })
    },
    disconnect() {
      if (detach()) send('disconnect')
    },
  }
}

// 根会话为每一个获准的 Worker 独立创建 Inspector Session。关闭时先注销路由，避免旧会话重入新回调。
export function inspectorPeer(workerId) {
  const sessions = new Map()
  function drop(channel) {
    const session = sessions.get(channel)
    sessions.delete(channel)
    session?.disconnect()
  }
  function send(channel, packet) {
    bridge('worker', ['inspectorReply', workerId, { channel, ...packet }]).promise.catch(() => drop(channel))
  }
  function processCommand({ action, channel, id, method, params }) {
    if (!Session) return
    if (action === 'disconnect') {
      drop(channel)
      return
    }
    if (action === 'open') {
      try {
        const session = new Session()
        session.connect()
        sessions.set(channel, session)
        session.on('inspectorNotification', notification => {
          if (sessions.get(channel) === session) send(channel, { notification })
        })
      } catch (error) {
        drop(channel)
        send(channel, { closed: true, error: { code: error.code, message: error.message } })
      }
      return
    }
    const session = sessions.get(channel)
    if (!session || action !== 'post') return
    function done(error, result) {
      if (sessions.get(channel) !== session) return
      if (error) send(channel, { id, error: { code: error.code, message: error.message } })
      else send(channel, { id, result })
    }
    try {
      session.post(method, params, done)
    } catch (error) {
      done(error)
    }
  }
  return {
    processCommand,
    close() {
      for (const channel of sessions.keys()) drop(channel)
    },
  }
}
