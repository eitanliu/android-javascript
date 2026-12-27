import { alternateCall } from './host-sync'
import { WorkerAddresses, setAddressOwner } from './worker-addresses'

// 每个 isolate 内使用原生 SharedArrayBuffer。只有通过 Worker 发送的缓冲区才登记宿主共享区。
const records = new WeakMap()
const active = new Map()
let owner
let next = 0
const base64 = bytes => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')

export function isShared(value) {
  return typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer
}

export function identify(buffer) {
  let state = records.get(buffer)
  if (!state) {
    state = { id: owner + ':' + ++next, buffer, version: 0, references: 0 }
    records.set(buffer, state)
  }
  return state
}

// 按本地上一次已发布或已接收的状态生成差量。不同线程写入的无关位置不会相互覆盖。
function changes(state, first = false) {
  const view = new Uint8Array(state.buffer)
  const previous = state.previous
  const runs = []
  if (previous) {
    for (let i = 0; i < view.length;) {
      if (view[i] === previous[i]) {
        i++
        continue
      }
      const start = i++
      while (i < view.length && view[i] !== previous[i]) i++
      runs.push([start, base64(view.subarray(start, i))])
    }
  }
  if (!previous || runs.length) state.previous = view.slice()
  return [state.id, view.length, first ? base64(view) : null, runs]
}

function refresh([id, version, encoded]) {
  const state = active.get(id)
  if (!state || version <= state.version) return
  const bytes = Buffer.from(encoded, 'base64')
  if (state.buffer.byteLength < bytes.length) state.buffer.grow(bytes.length)
  const view = new Uint8Array(state.buffer)
  const previous = state.previous
  if (!previous) view.set(bytes)
  else {
    // 回包前又发生了本地写入，保留新值到下一次发布。
    for (let i = 0; i < bytes.length; i++) {
      if (i >= previous.length || view[i] === previous[i]) view[i] = bytes[i]
    }
  }
  state.previous = bytes
  state.version = version
}

export class SharedLink {
  addresses = new WorkerAddresses()
  #members = new Map()

  #join(state) {
    if (this.#members.has(state.id)) return
    this.#members.set(state.id, state)
    state.references++
    active.set(state.id, state)
  }
  write(packet, references) {
    const added = new Set()
    for (const state of references) {
      if (!this.#members.has(state.id)) added.add(state.id)
      this.#join(state)
    }
    if (this.#members.size) {
      packet.memory = Array.from(this.#members.values(), state => changes(state, added.has(state.id)))
    }
    return packet
  }
  accept(updates) {
    for (const update of updates ?? []) refresh(update)
  }
  read(packet) {
    if (!packet.memory) return
    for (const [kind, id, length, max] of packet.nodes) {
      if (kind !== 'shared') continue
      let state = active.get(id)
      if (!state) {
        const buffer = new SharedArrayBuffer(length, max == null ? undefined : { maxByteLength: max })
        state = { id, buffer, version: 0, references: 0 }
        records.set(buffer, state)
      }
      this.#join(state)
    }
    this.accept(packet.memory)
  }
  buffer(id) {
    return this.#members.get(id).buffer
  }
  close(updates) {
    this.addresses.clear()
    this.accept(updates)
    for (const state of this.#members.values()) {
      if (--state.references === 0) {
        active.delete(state.id)
        state.previous = undefined
      }
    }
    this.#members.clear()
  }
}

const atomicNames = ['load', 'store', 'exchange', 'compareExchange', 'add', 'sub', 'and', 'or', 'xor', 'wait', 'waitAsync', 'notify']
const integerTypes = [Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array, BigInt64Array, BigUint64Array]

export function installWorkerMemory(request, system) {
  setAddressOwner(system.sessionId ?? system.worker?.threadId ?? 0)
  if (!system.workerThreads || typeof Atomics !== 'object') return
  owner = system.sessionId
  const native = Object.fromEntries(atomicNames.map(key => [key, Atomics[key]]))
  function operation(name, args, canWait) {
    const [view, position, value, other] = args
    const state = records.get(view?.buffer)
    if (!state?.references) return native[name](...args)
    const waiting = name === 'wait' || name === 'waitAsync'
    if ((waiting || name === 'notify') && !(view instanceof Int32Array || view instanceof BigInt64Array)) {
      return native[name](...args)
    }
    // 用引擎的原子指令校验视图和索引，并按元素类型做 ToInteger / ToBigInt 转换。
    const index = Math.trunc(+position) || 0
    const current = native.load(view, index)
    if (!canWait && name === 'load') return current
    const Type = integerTypes.find(Type => view instanceof Type)
    const cell = new Type(1)
    const width = cell.BYTES_PER_ELEMENT
    const offset = view.byteOffset + index * width
    const bits = () => String(BigInt.asIntN(width * 8, BigInt(cell[0])))
    let operand = '0'
    let extra = '0'
    let stored
    if (name === 'notify') {
      operand = String(value === undefined ? 2147483647 : Math.max(0, Math.min(2147483647, Math.trunc(+value) || 0)))
    } else if (name !== 'load') {
      stored = native.store(cell, 0, value)
      operand = bits()
      if (name === 'compareExchange') {
        native.store(cell, 0, other)
        extra = bits()
      } else if (waiting) {
        const ms = +other
        const timeout = Number.isNaN(ms) || ms === Infinity ? -1 : Math.max(0, Math.ceil(ms))
        extra = String(Math.min(timeout, Number.MAX_SAFE_INTEGER))
        if (name === 'waitAsync' && (current !== cell[0] || !timeout)) {
          return { async: false, value: current !== cell[0] ? 'not-equal' : 'timed-out' }
        }
        if (!canWait && name === 'wait') {
          throw Object.assign(new Error('Atomics.wait requires a supported call site'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
        }
      }
    }
    const command = [changes(state), name, offset, width, operand, extra]
    let immediate
    if (!canWait && !waiting) {
      // 引擎回调必须立即返回。同步更新本地镜像，同时向宿主提交同一原子操作。
      immediate = native[name](...args)
      state.previous.set(new Uint8Array(view.buffer, offset, width), offset)
    }
    const result = request('atomic', command).promise.then(reply => {
      refresh(reply.memory)
      if (waiting) return reply.value
      if (name === 'notify') return Number(reply.value)
      if (name === 'store') return stored
      cell[0] = width === 8 ? BigInt(reply.value) : Number(reply.value)
      return cell[0]
    })
    if (name === 'waitAsync') return { async: true, value: result }
    if (canWait) return result
    result.catch(error => process.emitWarning(error))
    return immediate
  }
  for (const name of atomicNames) {
    if (!native[name]) continue
    const method = new Proxy(native[name], {
      apply: (_, receiver, args) => operation(name, args, false),
    })
    if (name !== 'waitAsync') alternateCall(method, (...args) => operation(name, args, true))
    Atomics[name] = method
  }
}
