import { TextDecoder as Decoder, TextEncoder as Encoder, TextEncoderStream as EncoderStream } from '@exodus/bytes/encoding.js'
import { AbortController, AbortSignal, CustomEvent, Event, EventTarget } from './event-target'
import * as streams from 'web-streams-polyfill'
import { constructorNames } from './properties'
import { DOMException } from './dom-exception'

function invalid(name) {
  throw Object.assign(new TypeError('Invalid ' + name), { code: 'ERR_INVALID_ARG_TYPE' })
}

function decoderOptions(value) {
  if (value != null && typeof value !== 'object') invalid('options')
  return value ?? {}
}

class TextEncoder {
  #encoder = new Encoder()
  get encoding() {
    return this.#encoder.encoding
  }
  get [Symbol.toStringTag]() {
    return 'TextEncoder'
  }
  encode(value = '') {
    return this.#encoder.encode(value)
  }
  encodeInto(value, target) {
    if (typeof value !== 'string') invalid('src')
    if (!(target instanceof Uint8Array)) invalid('dest')
    return this.#encoder.encodeInto(value, target)
  }
}

class TextDecoder {
  #decoder
  constructor(encoding = 'utf-8', options) {
    const label = '' + encoding
    try {
      this.#decoder = new Decoder(label, decoderOptions(options))
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      throw Object.assign(new RangeError('The "' + label + '" encoding is not supported'), {
        code: 'ERR_ENCODING_NOT_SUPPORTED',
      })
    }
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
  decode(value = undefined, options) {
    const settings = decoderOptions(options)
    if (value !== undefined && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer) &&
        !(typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer)) invalid('list')
    try {
      return this.#decoder.decode(value, settings)
    } catch (error) {
      if (!this.fatal || !(error instanceof TypeError)) throw error
      throw Object.assign(new TypeError('The encoded data was not valid for encoding ' + this.encoding), {
        code: 'ERR_ENCODING_INVALID_ENCODED_DATA',
      })
    }
  }
}

class TextEncoderStream {
  #stream = new EncoderStream()

  get encoding() {
    return this.#stream.encoding
  }
  get readable() {
    return this.#stream.readable
  }
  get writable() {
    return this.#stream.writable
  }
}

class TextDecoderStream {
  #decoder
  #stream

  constructor(encoding = 'utf-8', options) {
    const decoder = new TextDecoder(encoding, options)
    this.#decoder = decoder
    this.#stream = new TransformStream({
      transform(chunk, controller) {
        if (chunk === undefined) invalid('chunk')
        const text = decoder.decode(chunk, { stream: true })
        if (text) controller.enqueue(text)
      },
      flush(controller) {
        const tail = decoder.decode()
        if (tail) controller.enqueue(tail)
      },
    })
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
  get readable() {
    return this.#stream.readable
  }
  get writable() {
    return this.#stream.writable
  }
}

for (const Type of [TextEncoder, TextDecoder, TextEncoderStream, TextDecoderStream]) {
  for (const key of Object.getOwnPropertyNames(Type.prototype)) {
    if (key !== 'constructor') Object.defineProperty(Type.prototype, key, { enumerable: true })
  }
}

// 流模块初始化时就会读取这些构造器。只在缺失时补充，保留系统实现。
constructorNames({
  ...streams, TextDecoder, TextEncoder,
  DOMException, CustomEvent, Event, EventTarget, AbortController, AbortSignal,
}, true)
constructorNames({ TextEncoderStream, TextDecoderStream })
globalThis.self ??= globalThis
globalThis.DOMException ??= DOMException
globalThis.Event ??= Event
if (globalThis.CustomEvent === undefined) {
  Object.defineProperty(globalThis, 'CustomEvent', { value: CustomEvent, writable: true, configurable: true })
}
globalThis.EventTarget ??= EventTarget
globalThis.AbortController ??= AbortController
globalThis.AbortSignal ??= AbortSignal
for (const [name, value] of Object.entries(streams)) globalThis[name] ??= value
globalThis.TextDecoder ??= TextDecoder
globalThis.TextEncoder ??= TextEncoder
globalThis.TextDecoderStream ??= TextDecoderStream
globalThis.TextEncoderStream ??= TextEncoderStream
