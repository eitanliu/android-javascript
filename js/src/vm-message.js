// 这段函数也以源码形式在子 isolate 初始化。只使用所在上下文的内建对象，不传递父侧原型和方法。
export function messageValues(ports) {
  const { defineProperty, getPrototypeOf, getOwnPropertyDescriptor, keys, hasOwn } = Object
  const { isArray, from } = Array
  const { isSafeInteger, isFinite } = Number
  const { transfer } = ArrayBuffer.prototype
  const byteLength = getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get
  const typed = getPrototypeOf(Uint8Array.prototype)
  const typedName = getOwnPropertyDescriptor(typed, Symbol.toStringTag).get
  const viewFields = [typed, DataView.prototype].map(prototype =>
    ['buffer', 'byteOffset', 'byteLength'].map(key => getOwnPropertyDescriptor(prototype, key).get))
  const views = new Map()
  for (const name of [
    'DataView', 'Uint8Array', 'Uint8ClampedArray', 'Int8Array', 'Uint16Array', 'Int16Array',
    'Uint32Array', 'Int32Array', 'BigUint64Array', 'BigInt64Array', 'Float16Array', 'Float32Array', 'Float64Array',
  ]) {
    if (typeof globalThis[name] === 'function') views.set(name, globalThis[name])
  }
  const errors = new Map([Error, TypeError, RangeError, SyntaxError, URIError, EvalError, ReferenceError].map(Type => [Type.name, Type]))
  let Exception = globalThis.DOMException
  if (typeof Exception !== 'function') {
    Exception = class extends Error {
      constructor(message, name) {
        super(message)
        defineProperty(this, 'name', { value: name, configurable: true })
        defineProperty(this, 'code', { value: name === 'DataCloneError' ? 25 : 0, configurable: true })
      }
    }
    defineProperty(Exception, 'name', { value: 'DOMException' })
  }
  const hex = from({ length: 256 }, (_, value) => value.toString(16).padStart(2, '0'))

  function reject(message = 'The object could not be cloned.') {
    throw new Exception(message, 'DataCloneError')
  }

  function portId(value) {
    const id = ports.id(value)
    if (id !== undefined && (!isSafeInteger(id) || id <= 0)) reject('Invalid MessagePort')
    return id
  }

  function bytes(buffer) {
    try {
      // Uint8Array 会把仅伪造原型的对象当作空数组，先通过内建访问器检查实际内部槽。
      byteLength.call(buffer)
      return new Uint8Array(buffer)
    } catch {
      reject('Cannot clone a detached ArrayBuffer')
    }
  }

  function transferItems(options) {
    if (options == null) return []
    const object = typeof options === 'object' || typeof options === 'function'
    if (object && typeof options[Symbol.iterator] === 'function') return options
    if (object) {
      const list = options.transfer
      if (list === undefined) return []
      if (list && typeof list !== 'string' && typeof list[Symbol.iterator] === 'function') return list
    }
    const field = object ? 'options.transfer' : 'transferList'
    throw Object.assign(new TypeError('Optional ' + field + ' argument must be an iterable'), {
      code: 'ERR_INVALID_ARG_TYPE',
    })
  }

  function encode(data, transferList = [], source) {
    const moved = []
    const portIds = []
    const buffers = []
    const listed = new Set()
    const ids = new Set()
    const seen = new Map()
    const nodes = []
    const pending = []
    for (const item of transferItems(transferList)) {
      // 发送端本身不能随消息移动。先拒绝整次转移，保留其他端点和缓冲区的所有权。
      if (source !== undefined && item === source) reject('Transfer list contains source port')
      if (!item || typeof item !== 'object' || item === globalThis) reject('Invalid transferable')
      if (listed.has(item)) reject('Duplicate transferable')
      listed.add(item)
      if (item instanceof ArrayBuffer) {
        if (typeof transfer !== 'function') reject('ArrayBuffer transfer is unavailable')
        bytes(item)
        buffers.push(item)
      } else {
        const id = portId(item)
        if (id === undefined || ids.has(id)) reject('Invalid transferable')
        ids.add(id)
        seen.set(item, ['port', moved.length])
        moved.push(item)
        portIds.push(id)
      }
    }

    // 所有引用都只指向本包的节点或转移列表，循环结构不依赖 JS 调用栈深度。
    function ref(value) {
      if (value === undefined) return ['u']
      if (typeof value === 'bigint') return ['bigint', String(value)]
      if (typeof value === 'number') {
        if (Object.is(value, -0)) return ['number', '-0']
        if (!isFinite(value)) return ['number', String(value)]
      }
      if (typeof value === 'function' || typeof value === 'symbol' || value === globalThis) reject()
      if (value === null || typeof value !== 'object') return value
      if (seen.has(value)) return seen.get(value)
      if (portId(value) !== undefined) reject('MessagePort is missing from transfer list')
      const link = ['ref', pending.length]
      seen.set(value, link)
      pending.push(value)
      return link
    }

    function node(value) {
      if (value instanceof ArrayBuffer) {
        let text = ''
        for (const byte of bytes(value)) text += hex[byte]
        return ['buffer', text]
      }
      if (ArrayBuffer.isView(value)) {
        const name = typedName.call(value) ?? 'DataView'
        const accessors = viewFields[name === 'DataView' ? 1 : 0]
        const buffer = accessors[0].call(value)
        if (!(buffer instanceof ArrayBuffer) || !views.has(name)) reject()
        bytes(buffer)
        return ['view', name, ref(buffer), accessors[1].call(value), accessors[2].call(value)]
      }
      if (value instanceof Date) return ['date', ref(value.getTime())]
      if (value instanceof RegExp) return ['regexp', value.source, value.flags]
      if (value instanceof Map) return ['map', from(value, ([key, child]) => [ref(key), ref(child)])]
      if (value instanceof Set) return ['set', from(value, ref)]
      if (value instanceof Exception) return ['dom', String(value.message), String(value.name)]
      if (value instanceof Error) {
        const name = errors.has(value.name) ? value.name : 'Error'
        const fields = ['error', name, String(value.message), typeof value.stack === 'string' ? value.stack : null]
        if (hasOwn(value, 'cause')) fields.push(ref(value.cause))
        return fields
      }
      const array = isArray(value)
      const proto = getPrototypeOf(value)
      if (!array && proto !== null && proto !== Object.prototype) reject()
      const entries = keys(value).map(key => [key, ref(value[key])])
      return array ? ['array', entries, value.length] : ['object', entries]
    }

    const root = ref(data)
    for (const value of pending) nodes.push(node(value))
    // 遍历属性期间可能抛错或分离缓冲区，完成整张图和转移列表的校验后才提交。
    for (const buffer of buffers) bytes(buffer)
    if (moved.length) ports.commit(moved)
    for (const buffer of buffers) transfer.call(buffer)
    return { root, nodes, ports: portIds }
  }

  function decode(packet) {
    if (!packet || !isArray(packet.nodes) || !isArray(packet.ports) || !hasOwn(packet, 'root')) reject()
    const { root, nodes, ports: portIds } = packet
    const distinct = new Set()
    for (const id of portIds) {
      if (!isSafeInteger(id) || id <= 0 || distinct.has(id)) reject()
      distinct.add(id)
    }
    const values = new Array(nodes.length)
    const received = []
    function validIndex(index, length) {
      return isSafeInteger(index) && index >= 0 && index < length
    }
    function read(item) {
      if (item === null || typeof item === 'string' || typeof item === 'boolean' || isFinite(item)) return item
      if (!isArray(item)) reject()
      const [tag, payload] = item
      if (tag === 'u' && item.length === 1) return undefined
      if (item.length !== 2) reject()
      if (tag === 'ref' && validIndex(payload, nodes.length)) return values[payload]
      if (tag === 'port' && validIndex(payload, portIds.length)) return received[payload]
      if (tag === 'bigint' && typeof payload === 'string' && /^-?\d+$/.test(payload)) return BigInt(payload)
      if (tag === 'number' && ['-0', 'NaN', 'Infinity', '-Infinity'].includes(payload)) return Number(payload)
      reject()
    }

    // 只构造已知的内建对象。先校验边和节点，最后才按已授权的编号取得端口。
    read(root)
    for (let i = 0; i < nodes.length; i++) {
      const item = nodes[i]
      if (!isArray(item)) reject()
      const [tag, value, data, stack, cause] = item
      if (tag === 'buffer') {
        if (typeof value !== 'string' || value.length % 2 || /[^\da-f]/i.test(value)) reject()
        const array = new Uint8Array(value.length / 2)
        for (let j = 0; j < array.length; j++) array[j] = parseInt(value.slice(j * 2, j * 2 + 2), 16)
        values[i] = array.buffer
      } else if (tag === 'view') {
        if (!views.has(value) || !isArray(data) || data[0] !== 'ref' || !validIndex(data[1], nodes.length) ||
            nodes[data[1]]?.[0] !== 'buffer') reject()
      } else if (tag === 'date') {
        const time = read(value)
        if (typeof time !== 'number') reject()
        values[i] = new Date(time)
      } else if (tag === 'regexp') {
        if (typeof value !== 'string' || typeof data !== 'string') reject()
        try {
          values[i] = new RegExp(value, data)
        } catch {
          reject()
        }
      } else if (tag === 'dom') {
        if (typeof value !== 'string' || typeof data !== 'string') reject()
        values[i] = new Exception(value, data)
      } else if (tag === 'error') {
        const Type = errors.get(value)
        if (!Type || typeof data !== 'string' || stack !== null && typeof stack !== 'string') reject()
        const error = new Type(data)
        if (stack !== null) defineProperty(error, 'stack', { value: stack, configurable: true, writable: true })
        if (item.length > 4) read(cause)
        values[i] = error
      } else {
        if (!isArray(value)) reject()
        if (tag === 'array' && validIndex(data, 0x100000000)) values[i] = new Array(data)
        else if (tag === 'object') values[i] = {}
        else if (tag === 'map') values[i] = new Map()
        else if (tag === 'set') values[i] = new Set()
        else reject()
        for (const entry of value) {
          if (tag === 'set') {
            read(entry)
            continue
          }
          if (!isArray(entry) || entry.length !== 2) reject()
          if (tag === 'map') read(entry[0])
          else if (typeof entry[0] !== 'string' || tag === 'array' && entry[0] === 'length') reject()
          read(entry[1])
        }
      }
    }

    for (let i = 0; i < nodes.length; i++) {
      const [tag, name, link, offset, length] = nodes[i]
      if (tag !== 'view') continue
      const buffer = read(link)
      const Type = views.get(name)
      const stride = Type.BYTES_PER_ELEMENT ?? 1
      if (!isSafeInteger(offset) || !isSafeInteger(length) || offset < 0 || length < 0 ||
          offset % stride || length % stride || offset + length > buffer.byteLength) reject()
      values[i] = new Type(buffer, offset, length / stride)
    }
    for (const id of portIds) {
      const port = ports.obtain(id)
      if (port === null || typeof port !== 'object') reject('Unknown MessagePort')
      received.push(port)
    }
    for (let i = 0; i < nodes.length; i++) {
      const item = nodes[i]
      const [tag, entries] = item
      const target = values[i]
      if (tag === 'object' || tag === 'array') {
        for (const [key, value] of entries) {
          defineProperty(target, key, { value: read(value), writable: true, configurable: true, enumerable: true })
        }
      } else if (tag === 'map') {
        for (const [key, value] of entries) target.set(read(key), read(value))
      } else if (tag === 'set') {
        for (const value of entries) target.add(read(value))
      } else if (tag === 'error' && item.length > 4) {
        defineProperty(target, 'cause', { value: read(item[4]), configurable: true, writable: true })
      }
    }
    return { data: read(root), ports: received }
  }

  return { encode, decode }
}
