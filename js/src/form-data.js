import { MIMEType } from 'whatwg-mimetype'
import { formatWithOptions } from 'node-inspect-extracted'

// Content-Type 可由多个字段合并而来，引号内的逗号仍属于参数。相同类型连续出现时保留首项声明的字符集。
export function bodyMimeType(value) {
  if (!value) return null
  let mime = null
  let charset
  let quoted = false
  let start = 0
  for (let index = 0; index <= value.length; index++) {
    if (quoted && value[index] === '\\') {
      if (index + 1 < value.length) index++
      continue
    }
    if (value[index] === '"') quoted = !quoted
    if (index !== value.length && (quoted || value[index] !== ',')) continue
    const next = MIMEType.parse(value.slice(start, index))
    start = index + 1
    if (!next || next.essence === '*/*') continue
    if (mime?.essence !== next.essence) charset = next.parameters.get('charset')
    else if (charset != null && !next.parameters.has('charset')) next.parameters.set('charset', charset)
    mime = next
  }
  return mime
}

function string(value) {
  if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string')
  const text = String(value)
  return text.toWellFormed?.() ?? new TextDecoder().decode(new TextEncoder().encode(text))
}

function entry(method, args) {
  const name = string(args[0])
  const value = args[1]
  if (!(value instanceof Blob)) {
    if (args.length > 2) {
      const label = typeof value === 'string' ? '"' + value + '"' : formatWithOptions({}, value)
      throw new TypeError('FormData.' + method + ': Expected value ("' + label + '") to be an instance of Blob.')
    }
    return [name, string(value)]
  }
  if (value instanceof File && args[2] === undefined) return [name, value]
  const filename = args[2] === undefined ? 'blob' : string(args[2])
  return [name, new File([value], filename, { type: value.type, lastModified: value.lastModified })]
}

// 即使 next() 已返回 done，随后追加的字段仍可从原游标读到。
const cursors = new WeakMap()
const formIterator = Object.create(Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())), {
  [Symbol.toStringTag]: { value: 'FormData Iterator', configurable: true },
  next: {
    configurable: true, enumerable: true, writable: true,
    value: function next() {
      const cursor = cursors.get(this)
      if (!cursor) throw new TypeError("'next' called on an object that does not implement interface FormData Iterator.")
      const fields = cursor.fields()
      if (cursor.index >= fields.length) return { value: undefined, done: true }
      const row = fields[cursor.index++]
      return { value: cursor.field == null ? row.slice() : row[cursor.field], done: false }
    },
  },
})

export class FormData {
  #fields = []

  constructor() {
    if (arguments[0] !== undefined) {
      throw new TypeError('FormData constructor: Argument 1 could not be converted to: undefined.')
    }
  }

  static #validate(receiver, method, count, required) {
    if (!(#fields in Object(receiver))) {
      throw Object.assign(new TypeError('Illegal invocation'), { code: 'ERR_INVALID_THIS' })
    }
    if (count < required) {
      throw new TypeError('FormData.' + method + ': ' + required + ' argument' + (required === 1 ? '' : 's') +
        ' required, but ' + (count ? 'only ' : '') + count + ' found.')
    }
  }

  static #iterate(receiver, field) {
    FormData.#validate(receiver)
    const iterator = Object.create(formIterator)
    cursors.set(iterator, { fields: () => receiver.#fields, field, index: 0 })
    return iterator
  }

  append(name, value) {
    FormData.#validate(this, 'append', arguments.length, 2)
    const pair = entry('append', arguments)
    this.#fields.push(pair)
  }

  set(name, value) {
    FormData.#validate(this, 'set', arguments.length, 2)
    const pair = entry('set', arguments)
    const index = this.#fields.findIndex(([key]) => key === pair[0])
    if (index === -1) this.#fields.push(pair)
    else {
      this.#fields[index] = pair
      this.#fields = this.#fields.filter(([key], i) => key !== pair[0] || i === index)
    }
  }

  delete(name) {
    FormData.#validate(this, 'delete', arguments.length, 1)
    const key = string(name)
    this.#fields = this.#fields.filter(([field]) => field !== key)
  }

  get(name) {
    FormData.#validate(this, 'get', arguments.length, 1)
    const key = string(name)
    return this.#fields.find(([field]) => field === key)?.[1] ?? null
  }

  getAll(name) {
    FormData.#validate(this, 'getAll', arguments.length, 1)
    const key = string(name)
    return this.#fields.filter(([field]) => field === key).map(([, value]) => value)
  }

  has(name) {
    FormData.#validate(this, 'has', arguments.length, 1)
    const key = string(name)
    return this.#fields.some(([field]) => field === key)
  }

  keys() {
    return FormData.#iterate(this, 0)
  }

  values() {
    return FormData.#iterate(this, 1)
  }

  entries() {
    return FormData.#iterate(this)
  }

  forEach(callback, receiver = globalThis) {
    FormData.#validate(this, 'forEach', arguments.length, 1)
    if (typeof callback !== 'function') {
      throw new TypeError("Failed to execute 'forEach' on 'FormData': parameter 1 is not of type 'Function'.")
    }
    for (const [key, value] of FormData.#iterate(this)) callback.call(receiver, value, key, this)
  }

  [Symbol.for('nodejs.util.inspect.custom')](depth, options) {
    const values = Object.create(null)
    for (const [name, value] of this.#fields) {
      const prior = values[name]
      if (Array.isArray(prior)) prior.push(value)
      else values[name] = prior ? [prior, value] : value
    }
    const text = formatWithOptions({ ...options, depth: options.depth ?? depth, colors: options.colors ?? true }, values)
    return 'FormData ' + text.slice(text.indexOf(']') + 2)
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
  throw new TypeError('Failed to parse body as FormData.')
}

function unescape(value) {
  return value.replace(/%0D|%0A|%22/gi, code => String.fromCharCode(parseInt(code.slice(1), 16)))
}

function dispositionFields(header) {
  const fields = /^content-disposition:[ \t]*form-data(;[^\r\n]*)/im.exec(header)?.[1]
  if (!fields) invalid()
  let name
  let filename
  let extended
  // 一次读取完整参数，保留引号内的分号。UTF-8 扩展文件名优先，只做一次百分号解码。
  for (const [, key, quoted, token] of fields.matchAll(/;[ \t]*([^;=\s]+)=(?:"([^"]*)"|([^;\s"]+))/g)) {
    switch (key.toLowerCase()) {
      case 'name':
        name = unescape(quoted ?? token)
        break
      case 'filename':
        filename = unescape(quoted ?? token)
        break
      case 'filename*':
        // Node 24 检查 UTF-8 前缀后固定跳过七个字符，包括非空语言标签的情况。
        if (!token || !/^utf-8/i.test(token)) invalid()
        extended = decodeURIComponent(token.slice(7))
        break
    }
  }
  if (name === undefined) invalid()
  return { name, filename: extended ?? filename }
}

export function parseForm(type, bytes) {
  const mime = bodyMimeType(type)
  const form = new FormData()
  if (mime?.essence === 'application/x-www-form-urlencoded') {
    for (const [name, value] of new URLSearchParams(bytes.toString('utf8'))) form.append(name, value)
    return form
  }
  const boundary = mime?.parameters.get('boundary')
  if (mime?.essence !== 'multipart/form-data') {
    throw new TypeError('Content-Type was not one of "multipart/form-data" or "application/x-www-form-urlencoded".')
  }
  if (!boundary) invalid()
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
    const { name, filename } = dispositionFields(header)
    const start = headerEnd + 4
    let end = start
    do {
      end = bytes.indexOf(separator, end)
      if (end < 0) invalid()
      const next = end + separator.length
      if (['--', '\r\n'].includes(bytes.toString('ascii', next, next + 2))) break
      end += separator.length
    } while (true)
    const encoding = /^content-transfer-encoding:[ \t]*([^\r\n]+)/im.exec(header)?.[1].trim()
    const value = encoding === 'base64'
      ? Buffer.from(bytes.toString('latin1', start, end), 'base64')
      : bytes.subarray(start, end)
    if (filename == null) form.append(name, value.toString('utf8'))
    else {
      const type = /^content-type:[ \t]*([^\r\n]+)/im.exec(header)?.[1].trim() ?? 'text/plain'
      form.append(name, new File([value], filename, { type }))
    }
    offset = end + 2
  }
  invalid()
}
