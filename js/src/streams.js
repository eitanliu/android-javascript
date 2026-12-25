import { Stream as stream } from '@jspm/core/nodelibs/stream'
import * as web from 'web-streams-polyfill'
import { installBuffer } from './binary'
import { compressionStream, installWebAdapters, ReadableStreamTee } from './stream-web'
import { constructorNames } from './properties'

function bytes(chunk) {
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
  }
  return Buffer.from(chunk)
}

class MemoryBlob {
  #data

  get [Symbol.toStringTag]() {
    return 'Blob'
  }

  constructor(parts = [], options = {}) {
    this.#data = Buffer.concat(Array.from(parts, part => {
      if (part instanceof MemoryBlob) return part.#data
      if (part instanceof ArrayBuffer || ArrayBuffer.isView(part)) return bytes(part)
      return Buffer.from(String(part))
    }))
    const type = String(options.type ?? '')
    this.#type = /[^\x20-\x7e]/.test(type) ? '' : type.toLowerCase()
  }

  #type

  get type() {
    return this.#type
  }

  get size() {
    return this.#data.length
  }

  async arrayBuffer() {
    return Uint8Array.from(this.#data).buffer
  }

  async text() {
    return new TextDecoder().decode(this.#data)
  }

  async bytes() {
    return Uint8Array.from(this.#data)
  }

  textStream() {
    return this.stream().pipeThrough(new TextDecoderStream())
  }

  slice(start, end, type) {
    return new MemoryBlob([this.#data.subarray(start, end)], { type })
  }

  stream() {
    const chunk = Uint8Array.from(this.#data)
    return new ReadableStream({
      type: 'bytes',
      start(controller) {
        if (chunk.length) controller.enqueue(chunk)
        controller.close()
      },
    })
  }
}

class MemoryFile extends MemoryBlob {
  #name
  #lastModified

  get [Symbol.toStringTag]() {
    return 'File'
  }

  constructor(parts, name, options = {}) {
    super(parts, options)
    this.#name = String(name)
    this.#lastModified = options.lastModified ?? Date.now()
  }

  get name() {
    return this.#name
  }

  get lastModified() {
    return this.#lastModified
  }
}

function view(data) {
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  throw new TypeError('Expected a buffer, typed array or ArrayBuffer')
}

// end() 停止接收新写入，仍可能有尚未完成的异步写入。无自动销毁时要等待 finish。
function installCompletion() {
  const original = stream.finished
  const promise = stream.promises.finished
  const pending = (value, options) => options?.writable !== false && value?.writableEnded &&
    !value.writableFinished && !value.destroyed && !value._writableState?.autoDestroy
  function finished(value, options, callback) {
    if (typeof options === 'function') {
      callback = options
      options = {}
    }
    if (!pending(value, options) || typeof callback !== 'function') return original(value, options, callback)
    const signal = options?.signal
    let active = true
    let detach
    function cleanup() {
      active = false
      value.off('finish', complete)
      value.off('close', close)
      value.off('error', done)
      signal?.removeEventListener('abort', abort)
      detach?.()
    }
    function done(error) {
      if (!active) return
      cleanup()
      callback.call(value, error)
    }
    function complete() {
      if (options?.readable !== false && value._readableState && !value.readableEnded) {
        detach = original(value, { ...options, writable: false }, done)
      } else done()
    }
    function close() {
      if (!value.writableFinished) done(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }))
    }
    function abort() {
      done(Object.assign(new Error('The operation was aborted'), {
        code: 'ABORT_ERR', name: 'AbortError', cause: signal.reason,
      }))
    }
    value.once('finish', complete)
    value.once('close', close)
    if (options?.error !== false) value.once('error', done)
    if (signal?.aborted) queueMicrotask(abort)
    else signal?.addEventListener('abort', abort, { once: true })
    return cleanup
  }
  stream.finished = finished
  stream.promises.finished = (value, options) => {
    if (!pending(value, options)) return promise(value, options)
    return new Promise((resolve, reject) => {
      finished(value, options, error => error ? reject(error) : resolve())
    })
  }
}

async function buffer(input) {
  const chunks = []
  for await (const chunk of input) chunks.push(bytes(chunk))
  return Buffer.concat(chunks)
}

const consumers = {
  buffer,
  async bytes(input) {
    return Uint8Array.from(await buffer(input))
  },
  async text(input) {
    return (await buffer(input)).toString('utf8')
  },
  async json(input) {
    return JSON.parse(await consumers.text(input))
  },
  async arrayBuffer(input) {
    return Uint8Array.from(await buffer(input)).buffer
  },
  async blob(input) {
    return new Blob([await buffer(input)])
  },
}

export function streamModules(bufferModule, zlib) {
  installCompletion()
  constructorNames({ Blob: MemoryBlob, File: MemoryFile }, true)
  const { Stream, Readable, Writable, Duplex, Transform, PassThrough } = stream
  constructorNames({ Stream, Readable, Writable, Duplex, Transform, PassThrough, ReadableStreamTee, Buffer: bufferModule.Buffer })
  globalThis.Blob ??= MemoryBlob
  globalThis.File ??= MemoryFile
  installBuffer(bufferModule)
  stream.setDefaultHighWaterMark(false, 64 * 1024)
  stream.duplexPair = (options = {}) => {
    function side() {
      return new stream.Duplex({
        ...options,
        read() {
          const resume = this.resumePeer
          this.resumePeer = null
          resume?.()
        },
        write(data, encoding, done) {
          if (this.other.destroyed) return done(new Error('Peer closed'))
          if (this.other.push(data)) done()
          else this.other.resumePeer = done
        },
        final(done) {
          this.other.push(null)
          done()
        },
        destroy(error, done) {
          this.resumePeer?.(error ?? new Error('Peer closed'))
          this.resumePeer = null
          if (this.other && !this.other.destroyed && !this.writableFinished) this.other.destroy(error)
          done(error)
        },
      })
    }
    const first = side()
    const second = side()
    first.other = second
    second.other = first
    return [first, second]
  }
  Object.assign(bufferModule, {
    Blob, File,
    isAscii: value => view(value).every(byte => byte < 128),
    isUtf8(value) {
      const data = view(value)
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(data)
        return true
      } catch {
        return false
      }
    },
  })
  installWebAdapters(stream)
  globalThis.CompressionStream ??= compressionStream(stream, zlib, false)
  globalThis.DecompressionStream ??= compressionStream(stream, zlib, true)
  constructorNames({ CompressionStream, DecompressionStream }, true)
  return {
    stream,
    'stream/promises': stream.promises,
    'stream/consumers': consumers,
    'stream/web': { ...web, ReadableStreamTee, TextEncoderStream, TextDecoderStream, CompressionStream, DecompressionStream },
  }
}
