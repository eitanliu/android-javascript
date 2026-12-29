import { failure } from './platform-operations'

// 当前连接仅持有脚本可见的值。对象编号和分组不跨连接复用，也不暴露宿主句柄。
let nextConnection = 0

export function commandError(message, number = -32000) {
  return failure(Error, 'ERR_INSPECTOR_COMMAND', 'Inspector error ' + number + ': ' + message)
}

export function parameter(value, type = 'string') {
  if (typeof value !== type) throw commandError('Invalid parameters', -32602)
  return value
}

function primitive(value) {
  const type = typeof value
  if (type === 'undefined') return { type }
  if (value === null) return { type, subtype: 'null', value }
  if (type === 'string' || type === 'boolean') return { type, value }
  if (type === 'number' || type === 'bigint') {
    const description = type === 'bigint' ? value + 'n' : Object.is(value, -0) ? '-0' : String(value)
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      return { type, unserializableValue: description, description }
    }
    return { type, value, description }
  }
}

// returnByValue 仅读取可枚举的自有值，不调用 toJSON。对循环或不可传输的值返回协议错误。
function snapshot(value, path = new Set()) {
  if (value == null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value + 0 : null
  if (path.has(value) || typeof value === 'symbol' || typeof value === 'bigint') {
    throw commandError("Object couldn't be returned by value")
  }
  path.add(value)
  try {
    if (Array.isArray(value)) return Array.from({ length: value.length }, (_, i) => snapshot(value[i], path) ?? null)
    const entries = []
    for (const name of Object.keys(value)) {
      const child = snapshot(value[name], path)
      if (child !== undefined) entries.push([name, child])
    }
    return Object.fromEntries(entries)
  } finally {
    path.delete(value)
  }
}

function describe(value) {
  const type = typeof value
  if (type === 'symbol') return { type, description: String(value) }
  const prototype = Object.getPrototypeOf(value)
  const ctor = prototype && Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value
  const className = typeof ctor === 'function' && ctor.name ? ctor.name : 'Object'
  if (type === 'function') return { type, className, description: Function.prototype.toString.call(value) }
  let subtype
  let description = className
  if (Array.isArray(value)) {
    subtype = 'array'
    description += '(' + value.length + ')'
  } else if (value instanceof Error) {
    subtype = 'error'
    description = value.stack || String(value)
  } else if (value instanceof Promise) {
    subtype = 'promise'
  } else if (value instanceof Date || value instanceof RegExp) {
    subtype = value instanceof Date ? 'date' : 'regexp'
    description = String(value)
  } else if (value instanceof Map || value instanceof Set) {
    subtype = value instanceof Map ? 'map' : 'set'
    description += '(' + value.size + ')'
  } else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    subtype = value instanceof ArrayBuffer ? 'arraybuffer' : value instanceof DataView ? 'dataview' : 'typedarray'
    description += '(' + (value.length ?? value.byteLength) + ')'
  }
  return subtype ? { type, subtype, className, description } : { type, className, description }
}

function preview(value, remote) {
  const result = { type: remote.type, description: remote.description, overflow: false, properties: [] }
  if (remote.subtype) result.subtype = remote.subtype
  for (const name of Object.keys(value)) {
    if (result.properties.length >= (Array.isArray(value) ? 100 : 5)) {
      result.overflow = true
      break
    }
    const field = Object.getOwnPropertyDescriptor(value, name)
    if (!field) continue
    if (!('value' in field)) {
      result.properties.push({ name, type: 'accessor' })
      continue
    }
    const child = primitive(field.value) ?? describe(field.value)
    const entry = { name, type: child.type, value: child.description ?? String(child.value) }
    if (child.subtype) entry.subtype = child.subtype
    result.properties.push(entry)
  }
  return result
}

export class RemoteValues {
  #objects = new Map()
  #connection = ++nextConnection
  #next = 0
  #exceptions = 0

  encode(value, options = {}) {
    const scalar = primitive(value)
    if (scalar) return scalar
    if (options.returnByValue) return { type: typeof value, value: snapshot(value) }
    const remote = describe(value)
    if (options.generatePreview && remote.type === 'object') remote.preview = preview(value, remote)
    remote.objectId = this.#connection + '.1.' + ++this.#next
    this.#objects.set(remote.objectId, { value, group: options.objectGroup ?? '' })
    return remote
  }

  exception(value, options, asynchronous = false) {
    const result = this.encode(value, { objectGroup: options.objectGroup, generatePreview: options.generatePreview })
    const exceptionDetails = {
      exceptionId: ++this.#exceptions,
      text: asynchronous ? 'Uncaught (in promise)' : 'Uncaught',
      exception: this.encode(value, { objectGroup: options.objectGroup }),
    }
    return { result, exceptionDetails }
  }

  lookup(id) {
    parameter(id)
    const entry = this.#objects.get(id)
    if (entry) return entry
    if (!/^-?\d+\.\d+\.\d+$/.test(id)) throw commandError('Invalid remote object id')
    throw commandError('Could not find object with given id')
  }

  release(id) {
    this.lookup(id)
    this.#objects.delete(id)
  }

  releaseGroup(group) {
    parameter(group)
    // 空名称表示没有分组，只能按 objectId 单独释放或在断开时统一清理。
    if (!group) return
    for (const [id, entry] of this.#objects) if (entry.group === group) this.#objects.delete(id)
  }

  clear() {
    this.#objects.clear()
  }

  argument(input) {
    if (!input || typeof input !== 'object') throw commandError('Invalid parameters', -32602)
    if (input.objectId !== undefined) return this.lookup(input.objectId).value
    if (input.unserializableValue === undefined) return input.value
    const text = parameter(input.unserializableValue)
    if (/^-?\d+n$/.test(text)) return BigInt(text.slice(0, -1))
    if (['-0', 'NaN', 'Infinity', '-Infinity'].includes(text)) return Number(text)
    throw commandError("Couldn't parse value object in call argument")
  }

  properties(params) {
    const { value, group } = this.lookup(params.objectId)
    const options = { objectGroup: group, generatePreview: params.generatePreview }
    const result = []
    const seen = new Set()
    let object = Object(value)
    const prototype = Object.getPrototypeOf(object)
    const visited = new Set()
    while (object && !visited.has(object)) {
      visited.add(object)
      for (const key of Reflect.ownKeys(object)) {
        if (seen.has(key)) continue
        seen.add(key)
        if (params.nonIndexedPropertiesOnly && typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key)) continue
        const field = Object.getOwnPropertyDescriptor(object, key)
        if (!field || params.accessorPropertiesOnly && 'value' in field) continue
        const entry = { name: String(key), configurable: field.configurable, enumerable: field.enumerable, isOwn: object === value }
        if (typeof key === 'symbol') entry.symbol = this.encode(key, options)
        if ('value' in field) {
          entry.value = this.encode(field.value, options)
          entry.writable = field.writable
        } else {
          entry.get = this.encode(field.get, options)
          entry.set = this.encode(field.set, options)
        }
        result.push(entry)
      }
      if (params.ownProperties) break
      object = Object.getPrototypeOf(object)
    }
    if (!prototype || params.accessorPropertiesOnly) return { result }
    return { result, internalProperties: [{ name: '[[Prototype]]', value: this.encode(prototype, { objectGroup: group }) }] }
  }
}
