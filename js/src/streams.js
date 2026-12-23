import stream, { promises } from '@jspm/core/nodelibs/stream'
import * as web from 'web-streams-polyfill'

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
    this.type = String(options.type ?? '').toLowerCase()
  }

  get size() {
    return this.#data.length
  }

  async arrayBuffer() {
    return Uint8Array.from(this.#data).buffer
  }

  async text() {
    return this.#data.toString()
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

async function buffer(input) {
  const chunks = []
  for await (const chunk of input) chunks.push(bytes(chunk))
  return Buffer.concat(chunks)
}

const consumers = {
  buffer,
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
  bufferModule.Blob = Blob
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
    'stream/promises': stream.promises ?? promises,
    'stream/consumers': consumers,
    'stream/web': web,
  }
}
