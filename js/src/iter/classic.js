import { inspect } from 'node-inspect-extracted'
import { failure, invalidArgumentType } from '../platform-operations'
import { syncBatchReaders } from '../readable-queue'

const sourceProtocol = Symbol.for('Stream.toAsyncStreamable')
const drain = Symbol.for('Stream.drainableProtocol')
const readers = new WeakMap()
const writers = new WeakMap()

function optionsObject(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalidArgumentType('options', 'of type object', options)
}

function checkSignal(signal, name) {
  if (signal !== undefined && typeof signal?.aborted !== 'boolean') {
    invalidArgumentType(name, 'an instance of AbortSignal', signal)
  }
}

function aborted() {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
}

// 兼容只提供 read/on/off 的读取端。监听先于读取安装，避免在检查缓冲区时遗漏同步结束。
async function* readEvents(source) {
  let ended = false
  let error
  let pending
  const wake = () => pending?.resolve()
  function end() {
    ended = true
    wake()
  }
  function fail(reason) {
    error = reason
    end()
  }
  source.on('readable', wake)
  source.on('end', end)
  source.on('error', fail)
  source.on('close', end)
  try {
    while (!ended && !source.readableEnded && !source.destroyed) {
      pending = Promise.withResolvers()
      const first = source.read()
      if (first === null) {
        await pending.promise
        continue
      }
      const batch = [first]
      while (source.readableLength > 0) {
        const next = source.read()
        if (next === null) break
        batch.push(next)
      }
      yield batch
    }
    if (error) throw error
  } finally {
    source.off('readable', wake)
    source.off('end', end)
    source.off('error', fail)
    source.off('close', end)
    if (!ended && !source.readableEnded) source.destroy?.()
  }
}

function fromReadable(readable) {
  if (readers.has(readable)) return readers.get(readable)
  let result
  if (typeof readable?.[sourceProtocol] === 'function') result = readable[sourceProtocol]()
  else {
    if (typeof readable?.read !== 'function' || typeof readable.on !== 'function' || typeof readable.off !== 'function') {
      invalidArgumentType('readable', 'an instance of Readable', readable)
    }
    result = readEvents(readable)
    result.stream = readable
  }
  readers.set(readable, result)
  return result
}

function byteLength(chunk) {
  if (typeof chunk === 'string') return Buffer.byteLength(chunk)
  if (chunk instanceof Uint8Array) return chunk.byteLength
  invalidArgumentType('chunk', 'of type string or an instance of Uint8Array', chunk)
}

// 同一适配器中等待 drain 的写操作共享一次监听。结束、异常与主动释放都必须结算等待者。
function adaptWriter(target, policy) {
  let bytes = 0
  let ending
  let closed = false
  let waiter
  function canWrite() {
    if (closed || target.destroyed || target.writableEnded || target.writableFinished) return null
    return (target.writableLength ?? 0) < (target.writableHighWaterMark ?? 65536)
  }
  function settle(error) {
    if (!waiter) return
    const blocked = waiter
    waiter = undefined
    target.off?.('drain', drained)
    target.off?.('error', settle)
    target.off?.('close', interrupted)
    if (error) blocked.reject(error)
    else blocked.resolve(true)
  }
  const drained = () => settle()
  const interrupted = () => settle(target.errored ?? aborted())
  function wait() {
    if (!waiter) {
      waiter = Promise.withResolvers()
      target.on('drain', drained)
      target.on('error', settle)
      target.on('close', interrupted)
    }
    return waiter.promise
  }
  function write(chunks, vector) {
    const ready = canWrite()
    if (ready === null) return Promise.reject(failure(Error, 'ERR_STREAM_WRITE_AFTER_END', 'write after end'))
    if (!ready && policy === 'strict') {
      return Promise.reject(failure(Error, 'ERR_INVALID_STATE',
        'Invalid state: Backpressure violation: buffer is full. Await each write() call to respect backpressure.'))
    }
    const discard = !ready && policy === 'drop-newest'
    let blocked = false
    if (vector && !discard) target.cork?.()
    try {
      for (const chunk of chunks) {
        const size = byteLength(chunk)
        if (!discard && target.write(chunk) === false) blocked = true
        bytes += size
      }
    } finally {
      if (vector && !discard) target.uncork?.()
    }
    if (blocked && policy === 'unbounded') return wait().then(() => undefined)
    return Promise.resolve()
  }
  function dispose() {
    if (canWrite() === null) return
    closed = true
    settle(aborted())
    target.destroy?.()
  }
  return {
    __proto__: null,
    get canWrite() { return canWrite() },
    writeSync(chunk) { return false },
    writevSync(chunks) { return false },
    write(chunk, options) {
      checkSignal(options?.signal, 'options.signal')
      try {
        return write([chunk], false)
      } catch (error) {
        return Promise.reject(error)
      }
    },
    writev(chunks, options) {
      checkSignal(options?.signal, 'options.signal')
      if (!Array.isArray(chunks)) invalidArgumentType('chunks', 'an instance of Array', chunks)
      return write(chunks, true)
    },
    endSync() { return -1 },
    end(options) {
      checkSignal(options?.signal, 'options.signal')
      if (ending) return ending
      if (canWrite() === null) return Promise.resolve(bytes)
      closed = true
      ending = new Promise((resolve, reject) => {
        if (!target.end) resolve(bytes)
        else target.end(error => error ? reject(error) : resolve(bytes))
      })
      return ending
    },
    fail(reason) {
      if (canWrite() === null) return
      closed = true
      settle(reason ?? aborted())
      target.destroy?.(reason)
    },
    async [Symbol.asyncDispose]() { dispose() },
    [Symbol.dispose]: dispose,
    [drain]() {
      const ready = canWrite()
      if (ready === null) return null
      return ready ? Promise.resolve(true) : wait()
    },
  }
}

function fromWritable(writable, options = {}) {
  if (typeof writable?.write !== 'function' || typeof writable.on !== 'function') {
    invalidArgumentType('writable', 'an instance of Writable', writable)
  }
  optionsObject(options)
  if (writable.writableObjectMode) {
    throw failure(TypeError, 'ERR_INVALID_STATE', 'Invalid state: Cannot create a stream/iter Writer from an object-mode Writable')
  }
  const { backpressure = 'strict' } = options
  if (!['strict', 'unbounded', 'drop-newest'].includes(backpressure)) {
    const reason = backpressure === 'drop-oldest' ? 'drop-oldest is not supported for classic stream.Writable' :
      "must be one of: 'strict', 'unbounded', 'drop-oldest', 'drop-newest'"
    throw failure(TypeError, 'ERR_INVALID_ARG_VALUE', "The property 'options.backpressure' " + reason + '. Received ' + inspect(backpressure))
  }
  if (!writers.has(writable)) writers.set(writable, new Map())
  const policies = writers.get(writable)
  if (!policies.has(backpressure)) policies.set(backpressure, adaptWriter(writable, backpressure))
  return policies.get(backpressure)
}

// 同步来源必须在 read() 返回前交付数据。背压只暂停当前批次，恢复后先发送尚未读取的部分。
function readableAdapter(Readable, source, options, sync) {
  const symbol = sync ? Symbol.iterator : Symbol.asyncIterator
  if (typeof source?.[symbol] !== 'function') invalidArgumentType('source', sync ? 'an instance of Iterable' : 'an instance of AsyncIterable', source)
  optionsObject(options)
  const { highWaterMark = 65536 } = options
  if (typeof highWaterMark !== 'number') invalidArgumentType('options.highWaterMark', 'of type number', highWaterMark)
  if (!Number.isSafeInteger(highWaterMark) || highWaterMark < 0) {
    const range = Number.isInteger(highWaterMark) ? '>= 0 && <= 9007199254740991' : 'an integer'
    throw failure(RangeError, 'ERR_OUT_OF_RANGE',
      'The value of "options.highWaterMark" is out of range. It must be ' + range + '. Received ' + inspect(highWaterMark))
  }
  const signal = sync ? undefined : options.signal
  checkSignal(signal, 'signal')
  const iterator = source[symbol]()
  let batch = []
  let index = 0
  let pumping = false
  let done = false
  async function pump(stream) {
    if (pumping || done) return
    pumping = true
    try {
      while (!stream.destroyed) {
        if (index >= batch.length) {
          const next = sync ? iterator.next() : await iterator.next()
          if (stream.destroyed) return
          if (next.done) {
            done = true
            stream.push(null)
            return
          }
          batch = next.value
          index = 0
          if (!batch.length) continue
        }
        if (!stream.push(batch[index++])) return
      }
    } catch (error) {
      stream.destroy(error)
    } finally {
      pumping = false
    }
  }
  const readable = new Readable({
    highWaterMark, signal,
    read() { pump(this) },
    destroy(error, callback) {
      if (done || typeof iterator.return !== 'function') {
        callback(error)
        return
      }
      done = true
      try {
        Promise.resolve(iterator.return()).then(() => callback(error), reason => callback(error ?? reason))
      } catch (reason) {
        callback(error ?? reason)
      }
    },
  })
  if (sync) syncBatchReaders.add(readable)
  return readable
}

function writableAdapter(Writable, writer) {
  if (typeof writer?.write !== 'function') invalidArgumentType('writer', 'an instance of Writer', writer)
  function send(method, args, callback) {
    try {
      const fn = writer[method + 'Sync']
      if (typeof fn === 'function') {
        const result = Reflect.apply(fn, writer, args)
        if (method === 'end' ? result !== -1 : result !== false) {
          queueMicrotask(callback)
          return
        }
      }
      const task = writer[method]?.(...args)
      Promise.resolve(task).then(() => callback(), callback)
    } catch (error) {
      // end 的回调在进入 final 后才入队，同步异常也要等这次调用完成再交付。
      queueMicrotask(() => callback(error))
    }
  }
  return new Writable({
    highWaterMark: Number.MAX_SAFE_INTEGER,
    write(chunk, encoding, callback) {
      send('write', [chunk], callback)
    },
    writev: typeof writer.writev === 'function' ? (entries, callback) => {
      send('writev', [entries.map(entry => entry.chunk)], callback)
    } : undefined,
    final(callback) {
      send('end', [], callback)
    },
    destroy(error, callback) {
      if (error && typeof writer.fail === 'function') {
        try {
          writer.fail(error)
        } catch (reason) {
          callback(reason)
          return
        }
      }
      // 原错误由写入回调、errored 和 writer.fail 交付，不在销毁完成时重复发出 error。
      callback()
    },
  })
}

export function installClassic(stream) {
  function toReadable(source, options = {}) {
    return readableAdapter(stream.Readable, source, options, false)
  }
  function toReadableSync(source, options = {}) {
    return readableAdapter(stream.Readable, source, options, true)
  }
  function toWritable(writer) {
    return writableAdapter(stream.Writable, writer)
  }
  return { fromReadable, fromWritable, toReadable, toReadableSync, toWritable }
}
