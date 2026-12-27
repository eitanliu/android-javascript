import { invalidArgumentType } from './platform-operations'

const asynchronous = Symbol.for('Stream.toAsyncStreamable')
const synchronous = Symbol.for('Stream.toStreamable')
const iterators = new WeakSet()

// 只有本模块创建的实例已经按 Readable 的规则分批，不能凭用户可写的 stream 属性判断。
export function isBatchIterator(value) {
  return iterators.has(value)
}

// 字节视图只暴露自己的范围。字符串按 UTF-8 编码，已有 Uint8Array（含 Buffer）保持原身份。
async function append(batch, value) {
  if (typeof value === 'string') batch.push(new TextEncoder().encode(value))
  else if (value instanceof Uint8Array) batch.push(value)
  else if (ArrayBuffer.isView(value)) batch.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
  else if (value instanceof ArrayBuffer || typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer) {
    batch.push(new Uint8Array(value))
  } else if (typeof value?.[asynchronous] === 'function') {
    await append(batch, await value[asynchronous]())
  } else if (typeof value?.[synchronous] === 'function') {
    await append(batch, value[synchronous]())
  } else if (typeof value?.[Symbol.asyncIterator] === 'function' || typeof value?.[Symbol.iterator] === 'function') {
    for await (const piece of value) await append(batch, piece)
  } else if (typeof value?.then === 'function') {
    await append(batch, await value)
  } else {
    invalidArgumentType('value', 'of type string or an instance of ArrayBuffer, ArrayBufferView, Iterable, or AsyncIterable or one of toStreamable or toAsyncStreamable', value)
  }
}

// 单次 read 后仅排空已就绪的数据。逐条 await 会改变预取时序，错误地把下一轮数据并入当前批次。
async function* iterate(source, normalize, finished, AbortError) {
  let ended = false
  let failure
  let wake
  let detached = false
  function notify() {
    wake?.()
    wake = undefined
  }
  source.on('readable', notify)
  const cleanup = finished(source, { writable: false }, error => {
    failure = error
    ended = true
    notify()
    if (detached) cleanup()
  })
  try {
    while (!ended) {
      const first = source.read()
      if (first === null) {
        if (!ended) await new Promise(resolve => { wake = resolve })
        continue
      }
      const chunks = [first]
      while (source.readableLength > 0) {
        const chunk = source.read()
        if (chunk === null) break
        chunks.push(chunk)
      }
      if (!normalize) yield chunks
      else {
        const batch = []
        for (const chunk of chunks) await append(batch, chunk)
        if (batch.length) yield batch
      }
    }
    if (failure) throw failure
  } finally {
    source.off('readable', notify)
    // 提前退出时由 finished 接收取消错误，避免移除监听器后产生未处理的 error 事件。
    detached = true
    if (ended) cleanup()
    else if (!source.destroyed) source.destroy(new AbortError())
  }
}

export function batchIterator(source, finished, AbortError) {
  const iterator = iterate(source, source.readableObjectMode || source.readableEncoding, finished, AbortError)
  iterator.stream = source
  iterators.add(iterator)
  return iterator
}
