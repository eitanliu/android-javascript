import { checkCloneable, messageTransfers, structuredClone } from './transfer'
import { isModule, moduleSource, restoreModule } from './wasm-modules'
import { identify, isShared } from './worker-memory'
import { MemoryBlob, MemoryFile, workerBlob } from './blob'
import { blockListRules, socketAddressData, SocketAddress } from './addresses'
import { addressId, WorkerAddresses } from './worker-addresses'

const views = new Map([
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
  BigInt64Array, BigUint64Array, Float32Array, Float64Array, DataView,
].map(Type => [Type.name, Type]))
if (typeof Float16Array === 'function') views.set('Float16Array', Float16Array)
const errors = new Map([Error, TypeError, RangeError, URIError, ReferenceError, SyntaxError, EvalError].map(Type => [Type.name, Type]))

function reject(message = 'The object could not be cloned') {
  throw new DOMException(message, 'DataCloneError')
}

// AndroidX 端口传递的是值。引用表保留循环、对象身份、稀疏数组和同一缓冲区上的多个视图。
export function packWorkerData(value, transfer = [], link) {
  const list = messageTransfers(transfer)
  // AndroidX 的跨会话协议只传递二进制和数据图，不能接管另一个会话的端口。
  for (const item of list) if (!(item instanceof ArrayBuffer)) reject('Found invalid value in transferList.')
  const nodes = []
  const seen = new Map()
  const shared = []
  const lists = new Map()
  const buffers = []
  function pack(item) {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item
    if (typeof item === 'number') {
      if (Object.is(item, -0)) return ['number', '-0']
      return Number.isFinite(item) ? item : ['number', String(item)]
    }
    if (typeof item === 'bigint') return ['bigint', String(item)]
    if (item === undefined) return ['undefined']
    if (typeof item !== 'object') reject()
    if (seen.has(item)) return [seen.get(item)]
    checkCloneable(item)
    const id = nodes.length
    nodes.push(null)
    seen.set(item, id)
    const address = socketAddressData(item)
    const rules = blockListRules(item)
    if (address) {
      nodes[id] = ['socketAddress', address]
    } else if (rules) {
      const key = addressId(rules)
      lists.set(key, item)
      nodes[id] = ['blockList', key]
    } else if (isShared(item)) {
      if (!link) reject()
      const state = identify(item)
      shared.push(state)
      nodes[id] = ['shared', state.id, item.byteLength, item.growable ? item.maxByteLength : null]
    } else if (isModule(item)) {
      const { bytes, options } = moduleSource(item)
      nodes[id] = ['wasm', buffers.push(bytes.slice().buffer) - 1, options]
    } else if (item instanceof MemoryBlob) {
      const { bytes, type, file } = workerBlob(item)
      nodes[id] = ['blob', bytes.length ? buffers.push(bytes.buffer) - 1 : null, type, file]
    } else if (item instanceof ArrayBuffer) {
      if (item.detached) reject()
      nodes[id] = ['buffer', item.byteLength ? buffers.push(item.slice(0)) - 1 : null]
    } else if (ArrayBuffer.isView(item)) {
      const type = Buffer.isBuffer(item) ? 'Uint8Array' : item.constructor.name
      if (!views.has(type)) reject()
      nodes[id] = ['view', type, pack(item.buffer), item.byteOffset, item.length ?? item.byteLength]
    } else if (item instanceof Date) nodes[id] = ['date', pack(item.getTime())]
    else if (item instanceof RegExp) nodes[id] = ['regexp', item.source, item.flags]
    else if (item instanceof Error) {
      nodes[id] = ['error', item.name, item.message, item.stack, Object.hasOwn(item, 'cause') ? [pack(item.cause)] : null]
    } else if (item instanceof Map) nodes[id] = ['map', Array.from(item, ([k, v]) => [pack(k), pack(v)])]
    else if (item instanceof Set) nodes[id] = ['set', Array.from(item, pack)]
    else {
      if (item instanceof Promise || item instanceof WeakMap || item instanceof WeakSet ||
          item instanceof MessagePort || item instanceof URL) reject()
      const props = Object.keys(item).map(key => [key, pack(item[key])])
      nodes[id] = ['properties', props, Array.isArray(item) ? item.length : null]
    }
    return [id]
  }
  const root = pack(value)
  // 全部内容可序列化后才分离发送方的缓冲区。不可克隆的其他成员不能使发送方丢失数据。
  if (list.length) structuredClone(null, { transfer: list })
  const packet = { root, nodes }
  if (link || lists.size) (link?.addresses ?? new WorkerAddresses()).write(packet, lists)
  Object.defineProperty(packet, 'buffers', { value: buffers })
  return link ? link.write(packet, shared) : packet
}

export function unpackWorkerData(packet, link, buffers = packet.buffers) {
  const { root, nodes } = packet
  link?.read(packet)
  const addresses = link?.addresses ?? (packet.addresses && new WorkerAddresses())
  addresses?.read(packet)
  const seen = new Map()
  function unpack(value) {
    if (!Array.isArray(value)) return value
    const [id, argument] = value
    if (id === 'undefined') return
    if (id === 'bigint') return BigInt(argument)
    if (id === 'number') return Number(argument)
    if (seen.has(id)) return seen.get(id)
    const [kind, a, b, c, d] = nodes[id]
    let item
    switch (kind) {
      case 'socketAddress':
        item = new SocketAddress(a)
        break
      case 'blockList':
        item = addresses.clone(a)
        break
      case 'shared':
        item = link.buffer(a)
        break
      case 'wasm':
        item = restoreModule({ bytes: new Uint8Array(buffers[a]), options: b })
        break
      case 'buffer':
        item = a === null ? new ArrayBuffer(0) : buffers[a]
        break
      case 'blob': {
        const parts = a === null ? [] : [buffers[a]]
        item = c ? new MemoryFile(parts, c[0], { type: b, lastModified: c[1] }) : new MemoryBlob(parts, { type: b })
        break
      }
      case 'view': {
        const Type = views.get(a)
        item = new Type(unpack(b), c, d)
        break
      }
      case 'date': item = new Date(unpack(a)); break
      case 'regexp': item = new RegExp(a, b); break
      case 'error': {
        const Type = errors.get(a) ?? Error
        item = new Type(b)
        seen.set(id, item)
        item.stack = c
        if (d != null) Object.defineProperty(item, 'cause', { value: unpack(d[0]), configurable: true, writable: true })
        break
      }
      case 'map':
        item = new Map()
        seen.set(id, item)
        for (const [key, entry] of a) item.set(unpack(key), unpack(entry))
        break
      case 'set':
        item = new Set()
        seen.set(id, item)
        for (const entry of a) item.add(unpack(entry))
        break
      case 'properties':
        item = b === null ? {} : new Array(b)
        seen.set(id, item)
        for (const [key, entry] of a) {
          Object.defineProperty(item, key, { value: unpack(entry), enumerable: true, writable: true, configurable: true })
        }
        break
      default: reject()
    }
    seen.set(id, item)
    return item
  }
  return unpack(root)
}
