import { Stream as stream } from '@jspm/core/nodelibs/stream'
import * as web from 'web-streams-polyfill'
import { installBuffer } from './binary'

function bytes(chunk) {
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
  }
  return Buffer.from(chunk)
}

class MemoryBlob {
  #data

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
      start(controller) {
        controller.enqueue(chunk)
        controller.close()
      },
    })
  }
}

class MemoryFile extends MemoryBlob {
  #name
  #lastModified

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

export function streamModules(bufferModule) {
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
  stream.Readable.fromWeb = (source, options) => stream.Readable.from(source, options)
  stream.Readable.toWeb = source => {
    const iterator = source[Symbol.asyncIterator]()
    return new ReadableStream({
      async pull(controller) {
        const { done, value } = await iterator.next()
        if (done) controller.close()
        else controller.enqueue(value)
      },
      cancel() {
        return iterator.return?.()
      },
    })
  }
  return {
    stream,
    'stream/promises': stream.promises,
    'stream/consumers': consumers,
    'stream/web': { ...web, TextEncoderStream, TextDecoderStream },
  }
}
