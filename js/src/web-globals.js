import { TextDecoder as Decoder, TextEncoder as Encoder, TextDecoderStream, TextEncoderStream } from '@exodus/bytes/encoding-lite.js'
import { AbortController, AbortSignal } from 'abort-controller/dist/abort-controller.mjs'
import * as streams from 'web-streams-polyfill'

class TextEncoder {
  #encoder = new Encoder()
  get encoding() {
    return this.#encoder.encoding
  }
  get [Symbol.toStringTag]() {
    return 'TextEncoder'
  }
  encode(value) {
    return this.#encoder.encode(value)
  }
  encodeInto(value, target) {
    return this.#encoder.encodeInto(value, target)
  }
}

class TextDecoder {
  #decoder
  constructor(encoding, options) {
    this.#decoder = new Decoder(encoding, options)
  }
  get encoding() {
    return this.#decoder.encoding
  }
  get fatal() {
    return this.#decoder.fatal
  }
  get ignoreBOM() {
    return this.#decoder.ignoreBOM
  }
  get [Symbol.toStringTag]() {
    return 'TextDecoder'
  }
  decode(value, options) {
    return this.#decoder.decode(value, options)
  }
}

for (const Type of [TextEncoder, TextDecoder]) {
  for (const key of Object.getOwnPropertyNames(Type.prototype)) {
    if (key !== 'constructor') Object.defineProperty(Type.prototype, key, { enumerable: true })
  }
}

// 流模块初始化时就会读取这些构造器。只在缺失时补充，保留系统实现。
globalThis.self ??= globalThis
globalThis.AbortController ??= AbortController
globalThis.AbortSignal ??= AbortSignal
for (const [name, value] of Object.entries(streams)) globalThis[name] ??= value
globalThis.TextDecoder ??= TextDecoder
globalThis.TextEncoder ??= TextEncoder
globalThis.TextDecoderStream ??= TextDecoderStream
globalThis.TextEncoderStream ??= TextEncoderStream

if (!('reason' in AbortSignal.prototype)) {
  const abort = AbortController.prototype.abort
  AbortController.prototype.abort = function (reason) {
    if (!this.signal.aborted) {
      if (reason === undefined) reason = Object.assign(new Error('This operation was aborted'), { name: 'AbortError', code: 20 })
      Object.defineProperty(this.signal, 'reason', { value: reason })
    }
    abort.call(this)
  }
  AbortSignal.prototype.throwIfAborted = function () {
    if (this.aborted) throw this.reason
  }
}
AbortSignal.abort ??= reason => {
  const controller = new AbortController()
  controller.abort(reason)
  return controller.signal
}
AbortSignal.timeout ??= delay => {
  const controller = new AbortController()
  setTimeout(() => controller.abort(Object.assign(new Error('Operation timed out'), { name: 'TimeoutError' })), delay)
  return controller.signal
}
