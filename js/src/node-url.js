import { URL as WebURL, URLSearchParams as WebParams } from 'whatwg-url'
import { inspect } from 'node-inspect-extracted'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import stripAnsi from 'strip-ansi'
export { URLPattern } from './url-pattern'

function typeError(code, message) {
  throw Object.assign(new TypeError(message), { code })
}

function missing(name) {
  typeError('ERR_MISSING_ARGS', 'The "' + name + '" argument must be specified')
}

function invalidThis(type) {
  typeError('ERR_INVALID_THIS', 'Value of "this" must be of type ' + type)
}

function string(value) {
  // 使用字符串提示转换对象，并保留用户的转换异常和 Symbol 的 TypeError。
  return ''.concat(value)
}

// 复用 WHATWG 解析器和实例原型。构造时完成关联，首次读取 searchParams 不应改变可观察到的自有属性。
const getParams = Object.getOwnPropertyDescriptor(WebURL.prototype, 'searchParams').get
export const URL = new Proxy(WebURL, {
  construct(target, args, type) {
    if (!args.length) missing('url')
    const input = string(args[0])
    const base = args[1] === undefined ? undefined : string(args[1])
    try {
      const value = Reflect.construct(target, [input, base], type)
      getParams.call(value)
      return value
    } catch {
      const error = Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL', input })
      if (base !== undefined) error.base = base
      throw error
    }
  },
})

function pairs(input) {
  if (input === undefined) return ''
  if (input === null || !['object', 'function'].includes(typeof input)) return string(input)
  const iterator = input[Symbol.iterator]
  if (iterator === undefined || iterator === null) {
    const record = new Map()
    for (const key of Reflect.ownKeys(input)) {
      if (!Object.prototype.propertyIsEnumerable.call(input, key)) continue
      record.set(string(key).toWellFormed(), string(input[key]))
    }
    return [...record]
  }
  if (typeof iterator !== 'function') typeError('ERR_ARG_NOT_ITERABLE', 'Query pairs must be iterable')
  const result = []
  const entries = { [Symbol.iterator]: () => iterator.call(input) }
  for (const pair of entries) {
    const values = pair != null && typeof pair !== 'string' && typeof pair[Symbol.iterator] === 'function'
      ? Array.from(pair, string) : []
    if (values.length !== 2) typeError('ERR_INVALID_TUPLE', 'Each query pair must be an iterable [name, value] tuple')
    result.push(values)
  }
  return result
}

export const URLSearchParams = new Proxy(WebParams, {
  construct: (target, args, type) => Reflect.construct(target, [pairs(args[0])], type),
})
WebURL.prototype.constructor = URL
WebParams.prototype.constructor = URLSearchParams

function method(owner, name, length, run) {
  const fn = { [name](...args) { return run(this, args) } }[name]
  Object.defineProperty(fn, 'length', { value: length })
  Object.defineProperty(owner, name, {
    value: fn, writable: true, enumerable: typeof name === 'string', configurable: true,
  })
}

for (const name of ['parse', 'canParse']) {
  const original = URL[name]
  method(URL, name, 1, (_, args) => {
    if (!args.length) missing('url')
    return original(...args)
  })
}

const urlProperties = ['href', 'origin', 'protocol', 'username', 'password', 'host', 'hostname', 'port', 'pathname', 'search', 'searchParams', 'hash']
const properties = Object.getOwnPropertyDescriptors(URL.prototype)
for (const name of ['toString', ...urlProperties, 'toJSON']) delete URL.prototype[name]
function checkUrl(value, receiver = false) {
  if (!(value instanceof WebURL)) {
    throw new TypeError(receiver ? 'Receiver must be an instance of class URL' :
      'Cannot read private member from an object whose class did not declare it')
  }
}
method(URL.prototype, 'toString', 0, value => {
  checkUrl(value, true)
  return properties.toString.value.call(value)
})
for (const name of urlProperties) {
  const { get, set } = properties[name]
  const property = Object.getOwnPropertyDescriptor({
    get [name]() {
      checkUrl(this, name === 'href' || name === 'search')
      return get.call(this)
    },
    set [name](value) {
      checkUrl(this)
      const input = string(value)
      try {
        set.call(this, input)
      } catch (error) {
        if (name !== 'href') throw error
        throw Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL', input })
      }
    },
  }, name)
  if (!set) property.set = undefined
  Object.defineProperty(URL.prototype, name, property)
}
method(URL.prototype, 'toJSON', 0, value => {
  checkUrl(value, true)
  return properties.toJSON.value.call(value)
})

// 仅供 showHidden 检视。用规范化地址和真实分量计算边界，保留空查询、空片段与缺省值的区别。
const context = Symbol('context')
const omitted = 0xffffffff
const schemes = new Map([['http:', 0], ['https:', 2], ['ws:', 3], ['ftp:', 4], ['wss:', 5], ['file:', 6]])
class URLContext {
  constructor(url) {
    const read = name => properties[name].get.call(url)
    const href = read('href')
    const protocol = read('protocol')
    const authority = href.startsWith('//', protocol.length)
    const username = read('username')
    const password = read('password')
    const port = read('port')
    const hash = href.indexOf('#')
    const query = href.indexOf('?')
    const search = query >= 0 && (hash < 0 || query < hash) ? query : -1
    const pathEnd = search >= 0 ? search : hash >= 0 ? hash : href.length
    this.href = href
    this.protocol_end = protocol.length
    this.username_end = protocol.length + (authority ? 2 + username.length : 0)
    this.host_start = this.username_end + (password ? password.length + 1 : 0)
    this.host_end = this.host_start + (username || password ? 1 : 0) + read('hostname').length
    this.pathname_start = pathEnd - read('pathname').length
    this.search_start = search < 0 ? omitted : search
    this.hash_start = hash < 0 ? omitted : hash
    this.port = port === '' ? omitted : Number(port)
    this.scheme_type = schemes.get(protocol) ?? 1
  }
  get hasPort() {
    return this.port !== omitted
  }
  get hasSearch() {
    return this.search_start !== omitted
  }
  get hasHash() {
    return this.hash_start !== omitted
  }
}
constructorNames({ URLContext })

method(URL.prototype, inspect.custom, 2, (value, [depth, options]) => {
  if (depth < 0 && !options?.stylize) return value
  const label = Object.getPrototypeOf(value)?.constructor?.name ?? 'URL'
  if (depth < 0) return label + (label === 'URL' ? ' {}' : ' [URL] {}')
  const data = Object.fromEntries(urlProperties.map(name => [name, value[name]]))
  if (options.showHidden) data[context] = new URLContext(value)
  return label + ' ' + inspect(data, options)
})

const iteratorProto = Object.getPrototypeOf(new WebParams().entries())
const cursors = new WeakMap()
const size = Object.getOwnPropertyDescriptor(WebParams.prototype, 'size').get
const visit = WebParams.prototype.forEach
function checkParams(value) {
  try {
    size.call(value)
  } catch {
    invalidThis('URLSearchParams')
  }
}

const stringArgs = { append: 2, delete: 1, get: 1, getAll: 1, has: 1, set: 2 }
for (const name of [...Object.keys(stringArgs), 'sort', 'toString', 'forEach', 'keys', 'values', 'entries']) {
  const original = WebParams.prototype[name]
  const required = stringArgs[name] ?? 0
  method(WebParams.prototype, name, original.length, (params, args) => {
    checkParams(params)
    if (name === 'forEach' && typeof args[0] !== 'function') invalidArgumentType('callback', 'of type function', args[0])
    if (args.length < required) {
      if (required === 1) missing('name')
      typeError('ERR_MISSING_ARGS', 'The "name" and "value" arguments must be specified')
    }
    for (let i = 0; i < required; i++) args[i] = string(args[i])
    if ((name === 'delete' || name === 'has') && args[1] !== undefined) args[1] = string(args[1])
    const result = original.apply(params, args)
    if (name === 'keys' || name === 'values' || name === 'entries') {
      cursors.set(result, { params, name, offset: 0 })
    }
    return result
  })
}
WebParams.prototype[Symbol.iterator] = WebParams.prototype.entries

// 检视迭代器时另取一份当前列表，不能消费原迭代器或触碰底层实现的内部字段。
const next = iteratorProto.next
method(iteratorProto, 'next', 0, iterator => {
  const cursor = cursors.get(iterator)
  if (!cursor) invalidThis('URLSearchParamsIterator')
  const item = next.call(iterator)
  if (!item.done) cursor.offset++
  return item
})
function listing(label, entries, multiline) {
  const space = multiline ? '\n  ' : ' '
  return label + ' {' + space + entries.join(',' + space) + ' }'
}
method(WebParams.prototype, inspect.custom, 2, (params, [depth, options]) => {
  checkParams(params)
  if (depth < 0) return options.stylize('[Object]', 'special')
  const inner = { ...options, depth: depth === null ? null : depth - 1 }
  const fields = []
  visit.call(params, (value, key) => {
    fields.push(inspect(key, inner) + ' => ' + inspect(value, inner))
  })
  const label = params.constructor.name
  if (!fields.length) return label + ' {}'
  return listing(label, fields, stripAnsi(fields.join(', ')).length > options.breakLength)
})
method(iteratorProto, inspect.custom, 2, (iterator, [depth, options]) => {
  const cursor = cursors.get(iterator)
  if (!cursor) invalidThis('URLSearchParamsIterator')
  if (depth < 0) return options.stylize('[Object]', 'special')
  const inner = { ...options, depth: depth === null ? null : depth - 1 }
  const remaining = []
  let index = 0
  visit.call(cursor.params, (value, key) => {
    if (index++ < cursor.offset) return
    remaining.push(cursor.name === 'keys' ? key : cursor.name === 'values' ? value : [key, value])
  })
  const multiline = inspect(remaining, inner).includes('\n')
  return listing(iterator[Symbol.toStringTag], remaining.map(item => inspect(item, inner)), multiline)
})
