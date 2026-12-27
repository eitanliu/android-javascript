import { alternateCall, hostOperation } from './host-sync'
import { inspectorPeer } from './inspector-websocket'
import { failure as nodeFailure } from './platform-operations'

const loopback = '127.0.0.1'

function failure(code, message, Type = Error) {
  return nodeFailure(Type, code, message)
}

function inactive() {
  return failure('ERR_INSPECTOR_NOT_ACTIVE', 'Inspector is not active')
}

// 发现信息只标识当前脚本会话，不把应用目录、入口文件和进程命令行发给客户端。
function discovery(service, path) {
  if (path === '/json/version') {
    return { Browser: process.release.name + '/' + process.version, 'Protocol-Version': '1.1' }
  }
  if (path === '/json/protocol') {
    const domains = {
      Runtime: ['enable', 'disable', 'evaluate', 'callFunctionOn', 'getProperties', 'releaseObject',
        'releaseObjectGroup', 'compileScript', 'runScript', 'awaitPromise', 'discardConsoleEntries', 'runIfWaitingForDebugger'],
      Console: ['enable', 'disable'],
    }
    return {
      version: { major: '1', minor: '1' },
      domains: Object.entries(domains).map(([domain, methods]) => ({
        domain, commands: methods.map(name => ({ name })),
      })),
    }
  }
  if (!['/json', '/json/', '/json/list', '/json/list/'].includes(path)) return
  const target = service.authority + '/' + service.id
  return [{
    id: service.id, type: 'node', title: 'JavaScript', description: 'JavaScript session', url: '',
    webSocketDebuggerUrl: service.url,
    devtoolsFrontendUrl: 'devtools://devtools/bundled/js_app.html?experiments=true&v8only=true&ws=' + target,
    devtoolsFrontendUrlCompat: 'devtools://devtools/bundled/inspector.html?experiments=true&v8only=true&ws=' + target,
  }]
}

function attach(Session, service, send) {
  const session = new Session()
  let connected = true
  session.connect()
  session.on('inspectorNotification', send)
  function report(id, code, message) {
    send({ id, error: { code, message } })
  }
  return {
    disconnect() {
      connected = false
      session.off('inspectorNotification', send)
      session.disconnect()
    },
    post(text) {
      let command
      try {
        command = JSON.parse(text)
      } catch {
        return report(null, -32700, 'Parse error')
      }
      if (!Number.isInteger(command?.id) || typeof command.method !== 'string') {
        return report(null, -32600, 'Invalid request')
      }
      const { id, method, params } = command
      if (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params))) {
        return report(id, -32602, 'Invalid parameters')
      }
      if (method === 'Runtime.runIfWaitingForDebugger') {
        send({ id, result: {} })
        service.waiting?.resolve()
        service.waiting = undefined
        return
      }
      try {
        session.post(method, params, (error, result) => {
          if (!connected) return
          if (!error) return send({ id, result })
          const details = /^Inspector error (-?\d+): ([\s\S]*)$/.exec(error.message)
          if (details) report(id, Number(details[1]), details[2])
          else report(id, -32603, 'Internal error')
        })
      } catch {
        report(id, -32603, 'Internal error')
      }
    },
  }
}

export function installInspectorLoopback(net, inspector, inspectorPromises, access) {
  const port = access?.port
  const { Session } = inspector
  const createServer = net.createServer
  const uuid = globalThis.crypto.randomUUID.bind(globalThis.crypto)
  let current
  let closing = Promise.resolve()

  function check([requested = port, host = loopback]) {
    if (current) {
      throw failure('ERR_INSPECTOR_ALREADY_ACTIVATED', 'Inspector is already activated. Close it with inspector.close() before activating it again.')
    }
    if (Number.isInteger(requested) && (requested < 0 || requested > 65535)) {
      throw failure('ERR_OUT_OF_RANGE', 'The value of "port" is out of range. It must be >= 0 && <= 65535. Received ' + requested, RangeError)
    }
    if (!Number.isInteger(port) || requested !== port || host !== loopback) {
      throw failure('ERR_ACCESS_DENIED', 'Inspector loopback endpoint is not authorized')
    }
  }

  const url = () => current?.url
  function wait() {
    if (!current?.url) throw inactive()
    current.waiting ??= Promise.withResolvers()
    return current.waiting.promise
  }
  const waitForDebugger = hostOperation('inspectorWaitForDebugger', wait, () => {
    if (!current?.url) throw inactive()
  })

  // dispose 必须同步撤销 URL 并开始释放套接字。可等待的 close 和下一次 open 都会等待宿主回收完成。
  function stop(service) {
    if (!service || current !== service) return closing
    current = undefined
    service.waiting?.reject(inactive())
    service.waiting = undefined
    if (!service.server) return closing
    closing = new Promise(resolve => {
      service.server.close(() => resolve())
      for (const release of service.peers.values()) release()
      service.peers.clear()
    })
    return closing
  }

  const close = () => {
    stop(current)
  }
  alternateCall(close, () => stop(current))

  const open = hostOperation('inspectorOpen', async (requested, host, pause) => {
    const service = { peers: new Map(), id: uuid(), discovery: path => discovery(service, path) }
    current = service
    try {
      await closing
      if (current !== service) throw inactive()
      const server = service.server = createServer(socket => {
        if (current !== service || !service.url || socket.remoteAddress !== loopback) {
          socket.destroy()
          return
        }
        const release = inspectorPeer(socket, service, send => attach(Session, service, send))
        service.peers.set(socket, release)
        socket.once('close', () => service.peers.delete(socket))
      })
      await new Promise((resolve, reject) => {
        server.on('error', error => {
          if (service.url) stop(service)
          else reject(error)
        })
        server.once('close', () => {
          if (!service.url) reject(inactive())
        })
        server.listen({ host: loopback, port }, resolve)
      })
      if (current !== service) throw inactive()
      const address = server.address()
      service.authority = loopback + ':' + address.port
      service.url = 'ws://' + service.authority + '/' + service.id
      process.debugPort = address.port
      if (pause) await wait()
      // Node 的释放方法与 close 一样，关闭所属脚本会话当前的监听端点，重开后旧句柄也仍然生效。
      const handle = {
        __proto__: null,
        [Symbol.dispose]() {
          stop(current)
        },
      }
      alternateCall(handle[Symbol.dispose], () => stop(current))
      return handle
    } catch (error) {
      await stop(service)
      throw error
    }
  }, check)
  Object.defineProperty(open, 'length', { value: 3 })
  Object.defineProperty(close, 'name', { value: '_debugEnd' })
  Object.defineProperty(url, 'name', { value: 'url' })
  const methods = { open, close, waitForDebugger, url }
  Object.assign(inspector, methods)
  Object.assign(inspectorPromises, methods)
}
