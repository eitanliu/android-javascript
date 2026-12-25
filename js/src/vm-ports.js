import { invalidArgumentType } from './platform-operations'
import { portTransfers } from './transfer'
import { messageValues } from './vm-message'

const groups = new WeakMap()

export function moveMessagePortToContext(port = undefined, context) {
  if (!portTransfers.has(port)) invalidArgumentType('port', 'a MessagePort', port)
  const prepare = portTransfers.get(port)
  if (!prepare) {
    throw Object.assign(new Error('Cannot send data on closed MessagePort'), { code: 'ERR_CLOSED_MESSAGE_PORT' })
  }
  const group = groups.get(context)
  if (!group) invalidArgumentType('contextifiedSandbox', 'a vm.Context', context)
  const transfer = prepare()
  transfer.validate()
  const moved = group.attach(transfer.target)
  transfer.commit()
  return moved
}

// 只在目标 isolate 执行。回调、消息和新端口全部由这里的内建对象构造。
function remotePorts(wire, values) {
  const links = new Map()
  const records = new WeakMap()
  const { parse, stringify } = JSON
  const send = (action, id, body) => wire.postMessage(stringify([action, id, body]))
  const token = {}
  class Handle {
    close() {
      const entry = records.get(this)
      if (entry.closed) return
      entry.closed = true
      entry.ref = false
      send('close', entry.id)
    }
    hasRef() {
      return records.get(this).ref
    }
    ref() {
      const entry = records.get(this)
      if (entry.closed) return
      entry.ref = true
      send('ref', entry.id)
    }
    unref() {
      const entry = records.get(this)
      if (entry.closed) return
      entry.ref = false
      send('unref', entry.id)
    }
  }
  class MessagePort extends Handle {
    constructor(key, id, ref) {
      super()
      if (key !== token) throw Object.assign(new TypeError('Illegal constructor'), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
      records.set(this, { id, ref, closed: false })
    }
    start() {
      const entry = records.get(this)
      if (!entry.closed) send('start', entry.id)
    }
    postMessage(data = undefined, transfer) {
      if (!arguments.length) {
        throw Object.assign(new TypeError('Not enough arguments to MessagePort.postMessage'), { code: 'ERR_MISSING_ARGS' })
      }
      const entry = records.get(this)
      const packet = codec.encode(data, transfer, this)
      if (entry.closed) return
      send('post', entry.id, packet)
      return true
    }
  }
  Object.defineProperty(MessagePort, 'name', { value: 'MessagePort' })
  for (const name of ['postMessage', 'start']) Object.defineProperty(MessagePort.prototype, name, { enumerable: true })
  function obtain(id, ref = true) {
    if (!links.has(id)) links.set(id, new MessagePort(token, id, ref))
    return links.get(id)
  }
  const codec = values({
    id: value => records.get(value)?.id,
    obtain,
    commit(list) {
      for (const value of list) {
        if (records.get(value).closed) {
          throw Object.assign(new Error('MessagePort is already detached'), { code: 25, name: 'DataCloneError' })
        }
      }
      for (const value of list) {
        const entry = records.get(value)
        entry.closed = true
        entry.ref = false
      }
    },
  })
  wire.onmessage = event => {
    const [action, id, packet] = parse(event.data)
    const target = links.get(id)
    if (!target || records.get(target).closed) return
    if (action === 'close') {
      records.get(target).closed = true
      records.get(target).ref = false
    } else if (action === 'message') {
      const { data, ports } = codec.decode(packet)
      if (typeof target.onmessage === 'function') {
        target.onmessage({ data, ports, type: 'message', target })
      }
    }
  }
  return {
    identify(value) {
      const entry = records.get(value)
      if (entry) return [entry.id, entry.ref]
    },
    obtain,
  }
}

// 每个上下文独占一张端点表。子端只能向已移入本上下文的端点发送结构化数据，不能调用宿主方法。
export function contextPorts(request, contextId, sandbox) {
  const links = new Map()
  const ids = new WeakMap()
  const endpoints = new WeakMap()
  const handles = new WeakMap()
  const detached = new Map()
  const collected = new FinalizationRegistry(id => detached.delete(id))
  let sequence = 0
  let ready = false
  let installing = false
  let closed = false
  let receiver

  function dispose() {
    if (closed) return
    closed = true
    receiver?.cancel()
    for (const { port } of links.values()) port.close()
    links.clear()
  }

  function send(action, id, packet) {
    if (!ready || closed) return
    request('context', ['send', contextId, JSON.stringify([action, id, packet])]).promise.catch(dispose)
  }

  function endpoint(port) {
    if (!endpoints.has(port)) throw new TypeError('Invalid MessagePort receiver')
    return endpoints.get(port)
  }

  class MessagePort {
    constructor(port) {
      endpoints.set(this, port)
    }
    postMessage(...args) {
      return endpoint(this).postMessage(...args)
    }
    start() {
      const port = endpoint(this)
      if (typeof this.onmessage === 'function') {
        port.onmessage = event => this.onmessage({ data: event.data, ports: event.ports, target: this, type: 'message' })
      }
      port.start()
    }
    ref() {
      endpoint(this).ref()
    }
    unref() {
      endpoint(this).unref()
    }
    hasRef() {
      return endpoint(this).hasRef()
    }
    close() {
      endpoint(this).close()
    }
  }
  Object.defineProperty(MessagePort, 'name', { value: 'MessagePort' })
  // 来自该上下文的 transferList 只可引用本表的有效端点。postMessage 再完成实际的队列转移。
  const codec = messageValues({
    id: value => ids.get(value),
    obtain: id => links.get(id)?.port,
    commit(list) {
      // 本端收到的嵌套端口已随上一条消息完成转移，只把属于本表的端点交给目标上下文。
      for (const port of list) {
        if (links.get(ids.get(port))?.port !== port) throw new DOMException('Unknown MessagePort', 'DataCloneError')
      }
    },
  })

  function start(port, id) {
    const ref = port.hasRef()
    port.onmessage = event => {
      for (const nested of event.ports) attach(nested)
      send('message', id, codec.encode(event.data, event.ports))
    }
    if (!ref) port.unref()
  }

  function listen() {
    if (!ready || closed || receiver || !links.size) return
    receiver = request('context', ['receive', contextId])
    receiver.promise.then(message => {
      receiver = undefined
      const [action, id, packet] = JSON.parse(message)
      const port = links.get(id)?.port
      if (port) {
        if (action === 'start') start(port, id)
        if (action === 'ref') port.ref()
        if (action === 'unref') port.unref()
        if (action === 'close') port.close()
        if (action === 'post') {
          const { data, ports } = codec.decode(packet)
          port.postMessage(data, ports)
        }
      }
      listen()
    }).catch(dispose)
  }

  function attach(port) {
    if (closed) throw Object.assign(new Error('The VM context is closed'), { code: 'ERR_VM_CONTEXT_CLOSED' })
    const id = ++sequence
    const handle = new MessagePort(port)
    handles.set(handle, id)
    ids.set(port, id)
    links.set(id, { port, handle })
    port.ref()
    port.once('close', () => {
      links.delete(id)
      // 已经关闭的句柄仍可被上下文引用。保留弱映射，后续求值能读回同一个失效句柄。
      detached.set(id, new WeakRef(handle))
      collected.register(handle, id)
      send('close', id)
      if (!links.size) {
        receiver?.cancel()
        receiver = undefined
      }
    })
    listen()
    return handle
  }

  const group = {
    attach, dispose,
    identify(value) {
      const id = handles.get(value)
      if (id) return [id, endpoints.get(value).hasRef()]
    },
    obtain: id => links.get(id)?.handle ?? detached.get(id)?.deref(),
    install(helper, binding) {
      if (ready || !links.size) return ''
      installing = true
      return helper + '.installPorts((' + remotePorts.toString() + ')(' + binding + ', ' + messageValues.toString() +
        ')); ' + binding + ' = undefined;\n'
    },
    activate() {
      if (!installing) return
      installing = false
      ready = true
      listen()
    },
  }
  groups.set(sandbox, group)
  return group
}
