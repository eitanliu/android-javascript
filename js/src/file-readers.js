import { nextResourceId } from './async-hooks'
import { validateDescriptor } from './file-api'
import { handleClosing } from './file-handle-state'
import { fileLineReader } from './readline'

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

let attachIteration
export function installFileIteration(attach) {
  attachIteration = attach
}

export function attachFileReaders(FileHandle, fs) {
  const identifiers = new WeakMap()
  const streams = new WeakSet()
  attachIteration?.(FileHandle, streams, fs)
  const methods = {
    getAsyncId() {
      if (!identifiers.has(this)) identifiers.set(this, nextResourceId())
      return identifiers.get(this)
    },
    readLines(options = {}) {
      validateDescriptor(this.fd)
      return fileLineReader(this.createReadStream(options))
    },
    readableWebStream(options = {}) {
      if (this.fd === -1 || handleClosing(this) || streams.has(this)) {
        const state = this.fd === -1 ? 'closed' : handleClosing(this) ? 'closing' : 'locked'
        throw Object.assign(new Error('Invalid state: The FileHandle is ' + state), { code: 'ERR_INVALID_STATE' })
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
