import events from './events'
import { nextResourceId } from './async-hooks'

class FileLines extends events.EventEmitter {
  #partial = ''
  #carriageReturn = false

  constructor(stream) {
    super()
    this.input = stream
    this.terminal = false
    this.closed = false
    stream.on('data', chunk => this.#consume(chunk))
    stream.once('end', () => {
      if (!this.closed && this.#partial) this.emit('line', this.#partial)
      this.close()
    })
    stream.once('error', error => {
      this.emit('error', error)
      this.close()
    })
    stream.once('close', () => this.close())
  }

  #consume(text) {
    let start = 0
    for (let index = 0; index < text.length && !this.closed; index++) {
      const char = text[index]
      const pair = this.#carriageReturn && char === '\n'
      this.#carriageReturn = char === '\r'
      if (!this.#carriageReturn && char !== '\n') continue
      if (!pair) this.emit('line', this.#partial + text.slice(start, index))
      this.#partial = ''
      start = index + 1
    }
    if (!this.closed) this.#partial += text.slice(start)
  }

  pause() {
    this.input.pause()
    return this
  }
  resume() {
    if (!this.closed) this.input.resume()
    return this
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.#partial = ''
    this.pause()
    this.emit('close')
  }
  [Symbol.dispose]() {
    this.close()
  }
  async *[Symbol.asyncIterator]() {
    if (this.closed) return
    try {
      for await (const [line] of events.on(this, 'line', { close: ['close'] })) yield line
    } finally {
      this.close()
    }
  }
}

function byteStream(handle, autoClose) {
  let ended = false
  let onClose
  function finish(controller) {
    if (ended) return
    ended = true
    handle.off('close', onClose)
    if (controller) {
      const pending = controller.byobRequest
      controller.close()
      pending?.respond(0)
    }
    if (autoClose && handle.fd !== -1) return handle.close()
  }
  return new ReadableStream({
    type: 'bytes',
    autoAllocateChunkSize: 16384,
    start(controller) {
      onClose = () => finish(controller)
      handle.once('close', onClose)
    },
    async pull(controller) {
      const request = controller.byobRequest
      const size = Math.min(request?.view.byteLength ?? 16384, 65536)
      try {
        const { bytesRead, buffer } = await handle.read(Buffer.alloc(size), 0, size, null)
        if (ended) return
        if (!bytesRead) return finish(controller)
        const data = buffer.subarray(0, bytesRead)
        if (request) {
          request.view.set(data)
          request.respond(bytesRead)
        } else controller.enqueue(Uint8Array.from(data))
      } catch (error) {
        if (ended) return
        await finish()
        throw error
      }
    },
    cancel() {
      return finish()
    },
  })
}

export function attachFileReaders(FileHandle) {
  const identifiers = new WeakMap()
  const streams = new WeakSet()
  const methods = {
    getAsyncId() {
      if (!identifiers.has(this)) identifiers.set(this, nextResourceId())
      return identifiers.get(this)
    },
    readLines(options = {}) {
      if (this.fd === -1) throw Object.assign(new RangeError('File handle closed'), { code: 'ERR_OUT_OF_RANGE' })
      const input = this.createReadStream({ ...options, encoding: options.encoding ?? 'utf8' })
      return new FileLines(input)
    },
    readableWebStream(options = {}) {
      if (this.fd === -1 || streams.has(this)) {
        throw Object.assign(new Error('File handle closed or already used for a Web stream'), { code: 'ERR_INVALID_STATE' })
      }
      const stream = byteStream(this, options.autoClose ?? false)
      streams.add(this)
      return stream
    },
  }
  for (const [key, value] of Object.entries(methods)) {
    Object.defineProperty(FileHandle.prototype, key, { value, configurable: true, writable: true })
  }
}
