import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'

// 只跟踪当前会话创建的资源。系统引擎不暴露内部 Promise 和原生线程的生命周期。
let sequence = 1
let current = { id: sequence, trigger: 0, owner: {}, stores: new Map() }
const hooks = new Set()
const hookListeners = new WeakMap()
const ownerKey = Symbol('resourceOwner')
let updateDomain
export let hasPromisePrototype

// 复用 util.types 现成的代理识别，不在异步钩子初始化时加载流及密钥模块。
export function installPromiseCheck(check) {
  hasPromisePrototype = check
}

// 只有首次加载 domain 后才跟踪它的公开活动值。调用和恢复两侧都要看到各自的存储。
export function observeDomain(fn) {
  updateDomain = fn
}

function setFrame(frame) {
  current = frame
  updateDomain?.()
}

export function nextResourceId() {
  return ++sequence
}

function notify(name, ...args) {
  for (const hook of [...hooks]) {
    const listener = hookListeners.get(hook)?.[name]
    if (listener) Reflect.apply(listener, hook, args)
  }
}

function destroyed(id) {
  if (hooks.size) Promise.resolve().then(() => notify('destroy', id))
}

const finalizer = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry(destroyed) : null

function callback(fn) {
  if (typeof fn !== 'function') {
    throw Object.assign(new TypeError('Expected a function'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
}

class AsyncHook {
  constructor(options) {
    const listeners = Object.create(null)
    for (const name of ['init', 'before', 'after', 'destroy', 'promiseResolve']) {
      const fn = options[name]
      if (fn === undefined) continue
      if (typeof fn !== 'function') {
        throw Object.assign(new TypeError('hook.' + name + ' must be a function'), { code: 'ERR_ASYNC_CALLBACK' })
      }
      listeners[name] = fn
    }
    // 只采用注册时传入的回调，实例上之后写入的同名属性不参与分发。
    hookListeners.set(this, listeners)
  }
  enable() {
    hooks.add(this)
    return this
  }
  disable() {
    hooks.delete(this)
    return this
  }
}

export class AsyncResource {
  #frame
  constructor(type, options = {}) {
    if (typeof type !== 'string') invalidArgumentType('type', 'of type string', type)
    if (!type && [...hooks].some(hook => hookListeners.get(hook)?.init)) {
      throw Object.assign(new TypeError('Invalid name for async "type": ' + type), { code: 'ERR_ASYNC_TYPE' })
    }
    const trigger = typeof options === 'number' ? options : options.triggerAsyncId
    if (trigger !== undefined && (!Number.isSafeInteger(trigger) || trigger < -1)) {
      throw Object.assign(new RangeError('Invalid triggerAsyncId value: ' + trigger), { code: 'ERR_INVALID_ASYNC_ID' })
    }
    const id = nextResourceId()
    this.#frame = { id, trigger: trigger ?? current.id, owner: options[ownerKey] ?? this, stores: current.stores }
    if (!options.requireManualDestroy && hooks.size) finalizer?.register(this, id, this)
    notify('init', id, type, this.#frame.trigger, this.#frame.owner)
  }
  asyncId() {
    return this.#frame.id
  }
  triggerAsyncId() {
    return this.#frame.trigger
  }
  runInAsyncScope(fn, receiver, ...args) {
    const previous = current
    setFrame(this.#frame)
    try {
      notify('before', current.id)
      try {
        return Reflect.apply(fn, receiver, args)
      } finally {
        notify('after', current.id)
      }
    } finally {
      setFrame(previous)
    }
  }
  bind(fn, receiver) {
    callback(fn)
    const resource = this
    const explicit = arguments.length > 1
    function bound(...args) {
      return resource.runInAsyncScope(fn, explicit ? receiver : this, ...args)
    }
    Object.defineProperty(bound, 'length', { configurable: true, value: fn.length })
    bound.asyncResource = resource
    return bound
  }
  static bind(fn, type, receiver) {
    callback(fn)
    const resource = new AsyncResource(type ?? (fn.name || 'bound-anonymous-fn'))
    return arguments.length > 2 ? resource.bind(fn, receiver) : resource.bind(fn)
  }
  emitDestroy() {
    finalizer?.unregister(this)
    destroyed(this.#frame.id)
    return this
  }
}

export function ownedResource(type, owner) {
  return new AsyncResource(type, { [ownerKey]: owner, requireManualDestroy: true })
}

// 系统 isolate 没有 Promise 钩子。让引擎调度原来的 await，只在暂停与继续两端切换存储。
export function resumeContext() {
  let frame
  let parent
  let direct
  function leave() {
    if (!parent) return
    setFrame(parent)
    parent = undefined
  }
  return {
    pause(value) {
      // 先在本次上下文读取 then。普通值也要防止引擎再次读取同一属性，原生 Promise 始终交还引擎。
      if (storageCreated && value !== null && (typeof value === 'object' || typeof value === 'function') &&
          !hasPromisePrototype(value)) {
        try {
          const then = value.then
          if (typeof then === 'function') value = { __proto__: null, then: bindReaction(then, value) }
          else value = direct = { __proto__: null, value }
        } catch (error) {
          value = { __proto__: null, get then() { throw error } }
        }
      }
      frame = { ...current }
      leave()
      return value
    },
    resume(value) {
      if (frame) {
        parent = current
        setFrame(frame)
        frame = undefined
      }
      const result = direct && value === direct ? direct.value : value
      direct = undefined
      return result
    },
    leave,
  }
}

// 内建 Promise 的回调在登记时捕获存储。直接 await 的 thenable 保留原始接收者，不向队列额外添加任务。
let storageCreated = false
export function bindReaction(listener, receiver) {
  if (!storageCreated || typeof listener !== 'function') return listener
  const frame = { ...current }
  return (...args) => {
    const parent = current
    setFrame(frame)
    try {
      return Reflect.apply(listener, receiver, args)
    } finally {
      setFrame(parent)
    }
  }
}

class RunScope {
  #storage
  #previous
  #disposed = false
  constructor(storage, previous) {
    this.#storage = storage
    this.#previous = previous
  }
  dispose() {
    if (this.#disposed) return
    this.#disposed = true
    this.#storage.enterWith(this.#previous)
  }
  [Symbol.dispose]() {
    this.dispose()
  }
}
constructorNames({ AsyncHook, RunScope })

class AsyncLocalStorage {
  #key = Symbol()
  #name
  #fallback
  constructor({ name = '', defaultValue } = {}) {
    storageCreated = true
    this.#name = String(name)
    this.#fallback = defaultValue
  }
  get name() {
    return this.#name
  }
  disable() {
    current.stores.delete(this.#key)
  }
  enterWith(store) {
    current.stores = new Map(current.stores).set(this.#key, store)
  }
  getStore() {
    return current.stores.has(this.#key) ? current.stores.get(this.#key) : this.#fallback
  }
  run(store, fn, ...args) {
    const previous = this.getStore()
    if (Object.is(previous, store)) return Reflect.apply(fn, null, args)
    this.enterWith(store)
    try {
      return Reflect.apply(fn, null, args)
    } finally {
      // 只还原本实例。回调内其他实例的 enterWith 和 disable 都应继续生效。
      this.enterWith(previous)
    }
  }
  exit(fn, ...args) {
    return this.run(undefined, fn, ...args)
  }
  withScope(store) {
    const previous = this.getStore()
    this.enterWith(store)
    return new RunScope(this, previous)
  }
  static bind(fn) {
    return AsyncResource.bind(fn)
  }
  static snapshot() {
    return AsyncLocalStorage.bind((fn, ...args) => fn(...args))
  }
}

export const asyncHooks = {
  get AsyncLocalStorage() {
    return AsyncLocalStorage
  },
  AsyncResource,
  // 来自构建时锁定的 Node 版本，仅表示资源类别编号，不表示系统引擎能产生所有原生事件。
  asyncWrapProviders: Object.freeze(Object.assign(Object.create(null), NODE_ASYNC_PROVIDERS)),
  createHook: options => new AsyncHook(options),
  executionAsyncId: () => current.id,
  executionAsyncResource: () => current.owner,
  triggerAsyncId: () => current.trigger,
}
