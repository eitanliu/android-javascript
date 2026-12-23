import { StringDecoder as Decoder } from '@jspm/core/nodelibs/string_decoder'

class StringDecoder {
  #decoder
  #bytes = Buffer.alloc(4)

  constructor(encoding) {
    this.#decoder = new Decoder(encoding)
    this.encoding = this.#decoder.encoding
  }
  get lastNeed() {
    return this.#decoder.lastNeed ?? 0
  }
  get lastTotal() {
    return this.lastNeed ? this.#decoder.lastTotal : 0
  }
  get lastChar() {
    if (this.#decoder.lastChar) this.#decoder.lastChar.copy(this.#bytes)
    return this.#bytes.subarray()
  }
  write(value) {
    if (typeof value === 'string') return value
    if (!ArrayBuffer.isView(value)) {
      throw Object.assign(new TypeError('Expected a buffer or view'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    return this.#decoder.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
  }
  text(value, offset) {
    this.#decoder = new Decoder(this.encoding)
    return this.write(value.subarray(offset))
  }
  end(value) {
    const result = (value == null ? '' : this.write(value)) + this.#decoder.end()
    this.#decoder = new Decoder(this.encoding)
    return result
  }
}

for (const field of ['lastChar', 'lastNeed', 'lastTotal']) {
  Object.defineProperty(StringDecoder.prototype, field, { enumerable: true })
}

export const stringDecoder = {
  StringDecoder: new Proxy(StringDecoder, {
    apply(target, receiver, args) {
      return new target(...args)
    },
  }),
}
