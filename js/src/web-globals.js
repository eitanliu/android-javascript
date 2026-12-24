import { TextDecoder as Decoder, TextEncoder as Encoder, TextDecoderStream, TextEncoderStream } from '@exodus/bytes/encoding-lite.js'
import { AbortController, AbortSignal, Event, EventTarget } from './event-target'
import * as streams from 'web-streams-polyfill'
import { constructorNames } from './properties'
import { DOMException } from './dom-exception'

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
constructorNames({
  ...streams, TextDecoder, TextEncoder, TextDecoderStream, TextEncoderStream,
  DOMException, Event, EventTarget, AbortController, AbortSignal,
}, true)
globalThis.self ??= globalThis
globalThis.DOMException ??= DOMException
globalThis.Event ??= Event
globalThis.EventTarget ??= EventTarget
globalThis.AbortController ??= AbortController
globalThis.AbortSignal ??= AbortSignal
for (const [name, value] of Object.entries(streams)) globalThis[name] ??= value
globalThis.TextDecoder ??= TextDecoder
globalThis.TextEncoder ??= TextEncoder
globalThis.TextDecoderStream ??= TextDecoderStream
globalThis.TextEncoderStream ??= TextEncoderStream
