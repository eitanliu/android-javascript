import { TextDecoder as Decoder, TextEncoder as Encoder, TextEncoderStream as EncoderStream } from '@exodus/bytes/encoding.js'
import { AbortController, AbortSignal, CustomEvent, Event, EventTarget } from './event-target'
import * as streams from 'web-streams-polyfill'
import { inspect } from 'node-inspect-extracted'
import { constructorNames } from './properties'
import { DOMException } from './dom-exception'
import { installNavigator } from './navigator'

function invalid(name) {
  throw Object.assign(new TypeError('Invalid ' + name), { code: 'ERR_INVALID_ARG_TYPE' })
}

function invalidReceiver(type) {
  throw Object.assign(new TypeError('Value of "this" must be of type ' + type), { code: 'ERR_INVALID_THIS' })
}

// 打包后私有字段降级为弱映射，显式保留 Node 访问非法接收者时的字段名称。
export function invalidStreamReceiver(receiver, field) {
  if (receiver == null) throw new TypeError("Cannot read properties of " + receiver + " (reading '#" + field + "')")
  throw new TypeError('Cannot read private member #' + field + ' from an object whose class did not declare it')
}

function decoderOptions(value) {
  if (value != null && typeof value !== 'object') invalid('options')
  return value ?? {}
}

class TextEncoder {
  #encoder = new Encoder()
  static #get(receiver) {
    if (!(#encoder in Object(receiver))) invalidReceiver('TextEncoder')
    return receiver.#encoder
  }
  get encoding() {
    return TextEncoder.#get(this).encoding
  }
  [inspect.custom](depth, options) {
    TextEncoder.#get(this)
    if (depth < 0) return options?.stylize?.('[' + this.constructor.name + ']', 'special') ?? this
    return inspect({ encoding: this.encoding }, options)
  }
  encode(value = '') {
    return TextEncoder.#get(this).encode(value)
  }
  encodeInto(value, target) {
    const encoder = TextEncoder.#get(this)
    if (typeof value !== 'string') invalid('src')
    if (!(target instanceof Uint8Array)) invalid('dest')
    return encoder.encodeInto(value, target)
  }
}

class TextDecoder {
  #decoder
  static #get(receiver) {
    if (!(#decoder in Object(receiver))) invalidReceiver('TextDecoder')
    return receiver.#decoder
  }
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
    return TextDecoder.#get(this).encoding
  }
  get fatal() {
    return TextDecoder.#get(this).fatal
  }
  get ignoreBOM() {
    return TextDecoder.#get(this).ignoreBOM
  }
  [inspect.custom](depth, options) {
    TextDecoder.#get(this)
    if (depth < 0) return options?.stylize?.('[' + this.constructor.name + ']', 'special') ?? this
    const { encoding, fatal, ignoreBOM } = this
    const fields = { encoding, fatal, ignoreBOM }
    if (options.showHidden) {
      fields[Symbol('flags')] = (fatal ? 2 : 0) | (ignoreBOM ? 4 : 0)
      // 系统引擎没有 Node 的 ICU Converter 句柄，不暴露底层解码器。
      fields[Symbol('handle')] = undefined
    }
    return this.constructor.name + ' ' + inspect(fields)
  }
  decode(value = undefined, options) {
    const decoder = TextDecoder.#get(this)
    const settings = decoderOptions(options)
    if (value !== undefined && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer) &&
        !(typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer)) invalid('list')
    try {
      return decoder.decode(value, settings)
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
    if (!(#stream in Object(this))) invalidStreamReceiver(this, 'handle')
    return this.#stream.encoding
  }
  get readable() {
    if (!(#stream in Object(this))) invalidStreamReceiver(this, 'transform')
    return this.#stream.readable
  }
  get writable() {
    if (!(#stream in Object(this))) invalidStreamReceiver(this, 'transform')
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
    if (!(#decoder in Object(this))) invalidStreamReceiver(this, 'handle')
    return this.#decoder.encoding
  }
  get fatal() {
    if (!(#decoder in Object(this))) invalidStreamReceiver(this, 'handle')
    return this.#decoder.fatal
  }
  get ignoreBOM() {
    if (!(#decoder in Object(this))) invalidStreamReceiver(this, 'handle')
    return this.#decoder.ignoreBOM
  }
  get readable() {
    if (!(#stream in Object(this))) invalidStreamReceiver(this, 'transform')
    return this.#stream.readable
  }
  get writable() {
    if (!(#stream in Object(this))) invalidStreamReceiver(this, 'transform')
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

// 与 perf_hooks 复用同一组构造器，替换全局 performance 不会改变模块持有的对象。
export function installEnvironmentGlobals(perf, system) {
  installNavigator(system)
  for (const [name, value] of Object.entries(perf)) {
    if (name.startsWith('Performance') && !(name in globalThis)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
    }
  }
  if (!('performance' in globalThis)) {
    let current = perf.performance
    const binding = {
      get performance() {
        return current
      },
      set performance(value) {
        current = value
      },
    }
    Object.defineProperty(globalThis, 'performance', Object.getOwnPropertyDescriptor(binding, 'performance'))
  }
}
