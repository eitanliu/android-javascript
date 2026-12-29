import path from 'path-browserify'
import { removeSocket, socketNode } from './memory-volume'

// 接收端一次只有一个未完成的 read 或 accept。半关闭把 EOF 排在所有已提交的数据之后。
class Inbox {
  items = []
  next

  take() {
    if (this.items.length) return this.items.shift()
    this.next ??= Promise.withResolvers()
    return this.next.promise
  }

  put(value) {
    if (!this.next) this.items.push(value)
    else {
      this.next.resolve(value)
      this.next = undefined
    }
  }
}

// 地址和句柄仅属于本次系统会话。不把卷内路径或抽象地址交给宿主套接字。
export function memoryPipes(fs, errno) {
  const listeners = new Map()
  const handles = new WeakMap()

  function failure(code, syscall, address) {
    const message = syscall + ' ' + code + (address === undefined ? '' : ' ' + address)
    return Object.assign(new Error(message), { code, syscall, errno: -errno[code], address })
  }

  function bind(address, listen) {
    const abstract = address.startsWith('\0')
    const file = abstract ? undefined : path.resolve(process.cwd(), address)
    let key
    try {
      key = abstract ? address : socketNode(fs, file, listen)
    } catch (error) {
      const code = listen && error.code === 'EEXIST' ? 'EADDRINUSE' : error.code
      throw failure(code, listen ? 'listen' : 'connect', address)
    }
    if (listen) {
      if (listeners.has(key)) throw failure('EADDRINUSE', 'listen', address)
      const id = {}
      const listener = { key, file, queue: new Inbox() }
      listeners.set(key, listener)
      handles.set(id, listener)
      return { id, path: address }
    }
    const listener = listeners.get(key)
    if (!listener) throw failure('ECONNREFUSED', 'connect', address)
    const client = { id: {}, queue: new Inbox() }
    const server = { id: {}, queue: new Inbox(), other: client }
    client.other = server
    handles.set(client.id, client)
    handles.set(server.id, server)
    listener.queue.put({ id: server.id, path: address })
    return { id: client.id, path: address }
  }

  function end(peer) {
    if (!peer.ended) peer.other.queue.put(null)
    peer.ended = true
  }

  function close(peer) {
    if (peer.closed) return
    peer.closed = true
    if (peer.other) {
      end(peer)
      peer.queue.put(null)
      return
    }
    listeners.delete(peer.key)
    peer.queue.next?.reject(failure('ECANCELED', 'accept'))
    for (const pending of peer.queue.items) close(handles.get(pending.id))
    if (peer.file) {
      try {
        // libuv 关闭监听时删除最初绑定的路径，即使原套接字已经被重命名。
        removeSocket(fs, peer.file)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
  }

  return async (method, id, value) => {
    if (method === 'pipeListen' || method === 'pipeConnect') return bind(id, method === 'pipeListen')
    const peer = handles.get(id)
    if (!peer) throw failure('EBADF', method)
    switch (method) {
      case 'accept':
      case 'read': return peer.queue.take()
      case 'write':
        if (peer.ended || peer.other.closed) throw failure('EPIPE', 'write')
        peer.other.queue.put(value)
        return Buffer.byteLength(value, 'base64')
      case 'option': return
      case 'end': return end(peer)
      case 'reset':
      case 'close': return close(peer)
      default: throw failure('ENOTSUP', method)
    }
  }
}
