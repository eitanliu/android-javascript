import { MIMEType } from 'whatwg-mimetype'

function string(value) {
  if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string')
  const text = String(value)
  return text.toWellFormed?.() ?? new TextDecoder().decode(new TextEncoder().encode(text))
}

function requireName(args) {
  if (!args.length) throw new TypeError('A form field name is required')
  return string(args[0])
}

function entry(args) {
  const name = requireName(args)
  if (args.length < 2) throw new TypeError('A form field value is required')
  const value = args[1]
  if (!(value instanceof Blob)) {
    if (args.length > 2) throw new TypeError('A filename requires a Blob')
    return [name, string(value)]
  }
  if (value instanceof File && args[2] === undefined) return [name, value]
  const filename = args[2] === undefined ? 'blob' : string(args[2])
  return [name, new File([value], filename, { type: value.type, lastModified: value.lastModified })]
}

export class FormData {
  #fields = []

  constructor() {
    if (arguments[0] !== undefined) throw new TypeError('Expected no FormData argument')
  }

  append(name, value) {
    this.#fields.push(entry(arguments))
  }

  set(name, value) {
    const pair = entry(arguments)
    const index = this.#fields.findIndex(([key]) => key === pair[0])
    if (index === -1) this.#fields.push(pair)
    else {
      this.#fields[index] = pair
      this.#fields = this.#fields.filter(([key], i) => key !== pair[0] || i === index)
    }
  }

  delete(name) {
    const key = requireName(arguments)
    this.#fields = this.#fields.filter(([field]) => field !== key)
  }

  get(name) {
    const key = requireName(arguments)
    return this.#fields.find(([field]) => field === key)?.[1] ?? null
  }

  getAll(name) {
    const key = requireName(arguments)
    return this.#fields.filter(([field]) => field === key).map(([, value]) => value)
  }

  has(name) {
    const key = requireName(arguments)
    return this.#fields.some(([field]) => field === key)
  }

  *keys() {
    for (const [key] of this) yield key
  }

  *values() {
    for (const [, value] of this) yield value
  }

  *entries() {
    for (let i = 0; i < this.#fields.length; i++) yield this.#fields[i].slice()
  }

  forEach(callback) {
    if (typeof callback !== 'function') throw new TypeError('Expected a callback')
    for (const [key, value] of this) callback.call(arguments[1], value, key, this)
  }

  get [Symbol.toStringTag]() {
    return 'FormData'
  }
}

Object.defineProperty(FormData.prototype, Symbol.iterator, {
  value: FormData.prototype.entries, configurable: true, writable: true,
})
for (const name of Object.getOwnPropertyNames(FormData.prototype)) {
  if (name !== 'constructor') Object.defineProperty(FormData.prototype, name, { enumerable: true })
}

const crlf = text => text.replace(/\r\n|\r|\n/g, '\r\n')
const escape = text => text.replaceAll('\r', '%0D').replaceAll('\n', '%0A').replaceAll('"', '%22')

// 构造时固定字段顺序、文件内容和分隔符，后续 set 或 delete 不影响已创建的请求。
export function multipart(form) {
  const boundary = '----formdata-' + crypto.randomUUID()
  const parts = []
  for (const [name, value] of form) {
    const field = '--' + boundary + '\r\nContent-Disposition: form-data; name="' + escape(crlf(name)) + '"'
    if (typeof value === 'string') {
      parts.push(field + '\r\n\r\n', crlf(value), '\r\n')
    } else {
      const filename = value.name ? '; filename="' + escape(value.name) + '"' : ''
      parts.push(field + filename + '\r\nContent-Type: ' + (value.type || 'application/octet-stream') + '\r\n\r\n', value, '\r\n')
    }
  }
  parts.push('--' + boundary + '--\r\n')
  return new Blob(parts, { type: 'multipart/form-data; boundary=' + boundary })
}

function invalid() {
  throw new TypeError('Failed to parse body as FormData')
}

function unescape(value) {
  return value.replace(/%0D|%0A|%22/gi, code => String.fromCharCode(parseInt(code.slice(1), 16)))
}

export function parseForm(type, bytes) {
  const mime = MIMEType.parse(type)
  const form = new FormData()
  if (mime?.essence === 'application/x-www-form-urlencoded') {
    for (const [name, value] of new URLSearchParams(bytes.toString('utf8'))) form.append(name, value)
    return form
  }
  const boundary = mime?.parameters.get('boundary')
  if (mime?.essence !== 'multipart/form-data' || !boundary) invalid()
  // 只把字段头和文本值解码为字符串，文件保留原始字节。
  const marker = Buffer.from('--' + boundary)
  const separator = Buffer.from('\r\n--' + boundary)
  let offset = 0
  while (bytes.indexOf(marker, offset) === offset) {
    offset += marker.length
    const suffix = bytes.toString('ascii', offset, offset + 2)
    if (suffix === '--') return form
    if (suffix !== '\r\n') invalid()
    const headerEnd = bytes.indexOf('\r\n\r\n', offset + 2)
    if (headerEnd < 0) invalid()
    const header = bytes.toString('utf8', offset + 2, headerEnd)
    const disposition = /^content-disposition:[ \t]*form-data(;[^\r\n]*)/im.exec(header)?.[1]
    const name = /;\s*name="([^"]*)"/i.exec(disposition)?.[1]
    if (name == null) invalid()
    const filename = /;\s*filename="([^"]*)"/i.exec(disposition)?.[1]
    const start = headerEnd + 4
    let end = start
    do {
      end = bytes.indexOf(separator, end)
      if (end < 0) invalid()
      const next = end + separator.length
      if (['--', '\r\n'].includes(bytes.toString('ascii', next, next + 2))) break
      end += separator.length
    } while (true)
    const value = bytes.subarray(start, end)
    if (filename == null) form.append(unescape(name), value.toString('utf8'))
    else {
      const type = /^content-type:[ \t]*([^\r\n]+)/im.exec(header)?.[1].trim() ?? 'text/plain'
      form.append(unescape(name), new File([value], unescape(filename), { type }))
    }
    offset = end + 2
  }
  invalid()
}
