import { failure, invalidArgumentType } from '../platform-operations'
import { handleClosing, retainHandle } from '../file-handle-state'
import { fileConsumer } from '../host-sync'
import { pull as transform, pullSync as transformSync } from './pipeline'
import { array, arraySync, arrayBuffer, arrayBufferSync, bytes as readBytes, bytesSync, text, textSync } from './source'

const invalidState = (message, Type = Error) => failure(Type, 'ERR_INVALID_STATE', 'Invalid state: ' + message)

function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    invalidArgumentType('options', 'of type object', value)
  }
}

function signalFor(options) {
  object(options)
  const { signal } = options
  if (signal !== undefined && (!signal || typeof signal !== 'object' || !('aborted' in signal))) {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
  return signal
}

function integer(name, value, min) {
  if (typeof value !== 'number') invalidArgumentType(name, 'of type number', value)
  if (!Number.isSafeInteger(value) || value < min) {
    const range = Number.isInteger(value) ? '>= ' + min + ' && <= 9007199254740991' : 'an integer'
    throw failure(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. It must be ' +
      range + '. Received ' + value)
  }
}

function settings(options) {
  object(options)
  const { autoClose = false, chunkSize = 131072, start = -1, limit = -1 } = options
  if (typeof autoClose !== 'boolean') invalidArgumentType('options.autoClose', 'of type boolean', autoClose)
  if (start !== -1) integer('options.start', start, 0)
  if (limit !== -1) integer('options.limit', limit, 1)
  integer('options.chunkSize', chunkSize, 1)
  return { autoClose, chunkSize, start, limit }
}

// 从已打开的句柄读取，不重新按路径打开文件。显式位置与描述符的当前位置相互独立。
function reader(handle, args, locks, sync, io, bridge) {
  const last = args.at(-1)
  const options = last && typeof last === 'object' && !('transform' in last) && !('write' in last) ? args.pop() : {}
  for (const [index, stage] of args.entries()) {
    if (typeof stage !== 'function' && typeof stage?.transform !== 'function') {
      invalidArgumentType('transforms[' + index + ']', 'of type function or an Object with transform()', stage)
    }
  }
  const { autoClose, chunkSize, start, limit } = settings(options)
  const signal = sync ? undefined : signalFor(options)
  if (sync && !io && (!bridge || args.length)) {
    throw failure(Error, 'ERR_SYNC_CALL_UNSUPPORTED', 'FileHandle.pullSync requires synchronous file access')
  }
  let position = start < 0 ? null : start
  let left = limit
  const allocate = () => Buffer.alloc(left < 0 ? chunkSize : Math.min(left, chunkSize))
  const advance = (bytes, count) => {
    if (position !== null) position += count
    if (left > 0) left -= count
    return [count === bytes.length ? bytes : bytes.subarray(0, count)]
  }
  locks.add(handle)
  if (sync && io) {
    const release = retainHandle(handle)
    const source = {
      __proto__: null,
      [Symbol.iterator]() {
        let closed = false
        function close() {
          if (!closed) {
            closed = true
            locks.delete(handle)
            release()
            if (autoClose) handle.close()
          }
          return { value: undefined, done: true }
        }
        return {
          __proto__: null,
          next() {
            if (closed || !left) return close()
            try {
              const bytes = allocate()
              const count = io.read(handle.fd, bytes, 0, bytes.length, position)
              return count ? { value: advance(bytes, count), done: false } : close()
            } catch (error) {
              close()
              throw error
            }
          },
          return: close,
        }
      },
    }
    return args.length ? transformSync(source, ...args) : source
  }
  if (bridge) bridge.release = () => locks.delete(handle)
  const source = {
    __proto__: null,
    async *[Symbol.asyncIterator]() {
      if (bridge) bridge.release = undefined
      const release = retainHandle(handle)
      try {
        while (left !== 0) {
          if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
          const bytes = allocate()
          const { bytesRead } = await handle.read(bytes, 0, bytes.length, position)
          if (!bytesRead) break
          yield advance(bytes, bytesRead)
        }
      } finally {
        locks.delete(handle)
        release()
        if (autoClose) await handle.close()
      }
    },
  }
  return args.length ? transform(source, ...args, options) : source
}

const diskReaders = new WeakMap()

// 不为磁盘伪造同步迭代器。仅当已知消费函数和来源都吻合，才在调用期间逐块读取。
function pairedConsumer(direct, consume) {
  return async invoke => {
    const bridge = {}
    let converted = false
    function target(handle) {
      const method = handle.pullSync
      const read = diskReaders.get(method)
      return {
        pullSync(...args) {
          if (!read) return Reflect.apply(method, handle, args)
          converted = true
          return read(handle, args, bridge)
        },
      }
    }
    function use(source, options) {
      if (!converted) return direct(source, options)
      // 同步消费者不处理 signal，也不能因转接额外触发 signal 的访问器。
      if (!options || typeof options !== 'object' || Array.isArray(options)) return consume(source, options)
      return consume(source, { __proto__: null, limit: options.limit, encoding: options.encoding })
    }
    try {
      return await invoke(use, target)
    } finally {
      bridge.release?.()
    }
  }
}

function bytes(value) {
  if (typeof value === 'string') return Buffer.from(value)
  if (value instanceof Uint8Array) return value
  invalidArgumentType('chunk', 'of type string or an instance of Uint8Array', value)
}

function createWriter(handle, options, locks, io) {
  const { autoClose, chunkSize, start, limit } = settings(options)
  let position = start < 0 ? null : start
  let left = limit
  let total = 0
  let pending = 0
  let closed = false
  let failed
  let ending
  locks.add(handle)
  const release = retainHandle(handle)

  function close() {
    closed = true
    locks.delete(handle)
    release()
    if (autoClose) return handle.close()
  }

  function progress(method, count, retries) {
    if (count === 0 && retries >= 5) {
      throw failure(Error, 'ERR_OPERATION_FAILED', method + ' failed after retries')
    }
    total += count
    return count ? 0 : retries + 1
  }

  // 在提交时预留位置和额度，避免并发写入覆盖；已落盘的部分不能因回退再次提交。
  async function submit(parts, size, signal) {
    let offset = position
    if (left >= 0) left -= size
    if (position !== null) position += size
    pending++
    try {
      let remaining = size
      let retries = 0
      let buffer
      if (parts.length === 1) buffer = parts[0]
      while (remaining > 0) {
        const result = buffer
          ? await handle.write(buffer, size - remaining, remaining, offset)
          : await handle.writev(parts, offset)
        const count = result.bytesWritten
        signal?.throwIfAborted()
        retries = progress(buffer ? 'write' : 'writev', count, retries)
        remaining -= count
        if (offset !== null) offset += count
        if (remaining && !buffer) buffer = Buffer.concat(parts)
      }
    } finally {
      pending--
    }
  }

  function write(value, vector, sync, options) {
    if (sync && (closed || pending)) return false
    if (failed) return Promise.reject(failed)
    if (closed) return Promise.reject(invalidState('The writer is closed', TypeError))
    const signal = sync ? undefined : signalFor(options)
    if (signal?.aborted) return Promise.reject(signal.reason)
    const parts = vector ? Array.from(value, bytes) : [bytes(value)]
    const size = parts.reduce((n, part) => n + part.byteLength, 0)
    if (left >= 0 && size > left) {
      if (sync) return false
      const name = vector ? 'writev' : 'write'
      return Promise.reject(failure(RangeError, 'ERR_OUT_OF_RANGE',
        'The value of "' + name + '" is out of range. It must be <= ' + left + ' bytes. Received ' + size))
    }
    if (!sync) return submit(parts, size, signal)
    if (!size) return true
    if (!io || size > chunkSize) return false
    const buffer = vector ? Buffer.concat(parts) : parts[0]
    let cursor = 0
    let retries = 0
    while (cursor < size) {
      let count
      try {
        count = io.write(handle.fd, buffer, cursor, size - cursor, position)
      } catch (error) {
        if (cursor) throw error
        return false
      }
      retries = progress('write', count, retries)
      cursor += count
      if (position !== null) position += count
    }
    if (left >= 0) left -= size
    return true
  }

  return {
    __proto__: null,
    write(chunk, options = {}) { return write(chunk, false, false, options) },
    writev(chunks, options = {}) { return write(chunks, true, false, options) },
    writeSync(chunk) { return write(chunk, false, true) },
    writevSync(chunks) { return write(chunks, true, true) },
    end(options = {}) {
      if (failed) return Promise.reject(failed)
      if (closed) return Promise.resolve(total)
      const signal = signalFor(options)
      if (signal?.aborted) return Promise.reject(signal.reason)
      ending = Promise.resolve(close()).then(() => total)
      return ending
    },
    endSync() {
      if (failed) return -1
      if (closed) return total
      if (pending || autoClose && !io) return -1
      close()
      return total
    },
    fail(reason) {
      if (closed) return
      failed = reason ?? invalidState('Failed')
      close()
    },
    [Symbol.asyncDispose]() {
      if (ending) return ending
      if (!closed) this.fail()
      return Promise.resolve()
    },
    [Symbol.dispose]() {
      this.fail()
    },
  }
}

export function attachFileIteration(FileHandle, locks, fs) {
  // 此处在宿主同步调用适配前捕获真实同步接口，只有内存卷提供。磁盘端由异步读写处理。
  const io = typeof fs.readSync === 'function' && typeof fs.writeSync === 'function'
    ? { read: fs.readSync.bind(fs), write: fs.writeSync.bind(fs) } : undefined
  function check(handle) {
    const reason = handle.fd === -1 ? 'closed' : handleClosing(handle) ? 'closing' : locks.has(handle) ? 'locked' : null
    if (reason) throw invalidState('The FileHandle is ' + reason)
  }
  Object.assign(FileHandle.prototype, {
    pull(...args) {
      check(this)
      return reader(this, args, locks, false, io)
    },
    pullSync(...args) {
      check(this)
      return reader(this, args, locks, true, io)
    },
    writer(options = {}) {
      check(this)
      return createWriter(this, options, locks, io)
    },
  })
  if (!io) {
    diskReaders.set(FileHandle.prototype.pullSync, (handle, args, bridge) => {
      check(handle)
      return reader(handle, args, locks, true, undefined, bridge)
    })
    for (const [direct, consume] of [[arraySync, array], [arrayBufferSync, arrayBuffer], [bytesSync, readBytes], [textSync, text]]) {
      fileConsumer(direct, pairedConsumer(direct, consume))
    }
  }
}
