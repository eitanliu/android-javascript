import EventEmitter from './events'
import { invalidArgumentType } from './platform-operations'
import { ResourceReference } from './resources'
import { v8 } from './v8-serialization'
import { uncaught } from './session-process'

function failure(code, message, Type = Error) {
  return Object.assign(new Type(message), { code })
}

// 通道只传预编码字符串。JSON 的 null 是字符串 "null"，端口的 null 专用于断开。
export function scriptIpc(target, { serialization, send, receive, child = false }) {
  const advanced = serialization === 'advanced'
  const reference = new ResourceReference('PipeWrap')
  let explicit = child ? undefined : true
  let listeners = 0
  let pendingBytes = 0
  let writes = Promise.resolve()
  let closed = false
  let attached = true
  const pending = []
  function update() {
    if (explicit ?? (listeners > 0 || pendingBytes > 0)) reference.ref()
    else reference.unref()
  }
  class Control extends EventEmitter {
    ref() {
      explicit = true
      update()
    }
    unref() {
      explicit = false
      update()
    }
  }
  const control = new Control()
  Object.defineProperty(Control, 'name', { value: 'Control' })
  target.channel = control
  target.connected = true
  reference.start()
  update()

  function added(name) {
    if (name !== 'message' && name !== 'disconnect') return
    listeners++
    update()
    if (name === 'message' && pending.length) process.nextTick(() => {
      while (attached && pending.length && target.listenerCount('message')) {
        target.emit('message', pending.shift(), undefined)
      }
    })
  }
  function removed(name) {
    if (name !== 'message' && name !== 'disconnect') return
    listeners--
    update()
  }
  target.on('newListener', added)
  target.on('removeListener', removed)

  function detach() {
    if (!attached) return
    attached = false
    target.connected = false
    target.channel = null
    pending.length = 0
    target.off('newListener', added)
    target.off('removeListener', removed)
  }
  function finish(notify = true) {
    if (closed) return
    closed = true
    detach()
    reference.stop()
    if (notify) target.emit('disconnect')
  }
  function report(error, callback) {
    if (typeof callback === 'function') process.nextTick(callback, error)
    else if (error) process.nextTick(() => target.emit('error', error))
  }

  function deliver(event, message) {
    try {
      target.emit(event, message, undefined)
    } catch (error) {
      uncaught(error, process.domain)
    }
  }

  target.send = function sendMessage(message, handle, options, callback) {
    if (typeof handle === 'function') {
      callback = handle
      handle = options = undefined
    } else if (typeof options === 'function') {
      callback = options
      options = undefined
    } else if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) {
      invalidArgumentType('options', 'of type object', options)
    }
    if (!attached) {
      report(failure('ERR_IPC_CHANNEL_CLOSED', 'Channel closed'), callback)
      return false
    }
    if (message === undefined) throw failure('ERR_MISSING_ARGS', 'The "message" argument must be specified', TypeError)
    if (!['string', 'object', 'number', 'boolean'].includes(typeof message)) {
      invalidArgumentType('message', 'one of type string, object, number, or boolean', message)
    }
    if (handle) throw failure('ERR_INVALID_HANDLE_TYPE', 'This handle type cannot be sent', TypeError)
    const data = advanced ? v8.serialize(message) : JSON.stringify(message)
    const size = advanced ? data.length + 4 : Buffer.byteLength(data) + 1
    const frame = advanced ? data.toString('base64') : data
    pendingBytes += size
    update()
    writes = writes.then(async () => {
      try {
        await send(frame)
        report(null, callback)
      } catch (error) {
        if (error.message === 'EPIPE') error.code = 'EPIPE'
        if (!options?.swallowErrors) report(error, callback)
      } finally {
        pendingBytes -= size
        update()
      }
    })
    // 与 Node 的管道一致，返回值用于通知背压，不丢弃超过阈值的消息。
    return pendingBytes < 2 * 65536
  }
  Object.defineProperty(target.send, 'name', { value: 'send' })

  target.disconnect = function disconnect() {
    if (!attached) {
      target.emit('error', failure('ERR_IPC_DISCONNECTED', 'IPC channel is already disconnected'))
      return
    }
    detach()
    writes = writes.then(() => send(null)).then(() => finish(), () => finish())
  }

  async function pump() {
    try {
      while (attached) {
        const frame = await receive()
        if (frame == null || !attached) break
        const message = advanced ? v8.deserialize(Buffer.from(frame, 'base64')) : JSON.parse(frame)
        const cmd = message?.cmd
        if (typeof cmd === 'string' && cmd.length > 5 && cmd.startsWith('NODE_')) {
          deliver('internalMessage', message)
        } else if (target.listenerCount('message')) deliver('message', message)
        else pending.push(message)
      }
    } finally {
      await writes
      finish()
    }
  }
  return { pump, flush: () => writes, abandon: () => finish(false) }
}
