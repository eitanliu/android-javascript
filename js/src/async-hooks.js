// 只跟踪当前会话创建的资源。系统引擎不暴露内部 Promise 和原生线程的生命周期。
let sequence = 1
let current = { id: sequence, trigger: 0, owner: {}, stores: new Map() }
const hooks = new Set()
const ownerKey = Symbol('resourceOwner')

export function nextResourceId() {
  return ++sequence
}

function notify(name, ...args) {
  for (const hook of [...hooks]) hook[name]?.(...args)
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
    for (const name of ['init', 'before', 'after', 'destroy', 'promiseResolve']) {
      const fn = options[name]
      if (fn === undefined) continue
      if (typeof fn !== 'function') {
        throw Object.assign(new TypeError('Invalid hook ' + name), { code: 'ERR_ASYNC_CALLBACK' })
      }
      this[name] = fn
    }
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
    if (typeof type !== 'string') {
      throw Object.assign(new TypeError('Expected a resource type'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    const trigger = typeof options === 'number' ? options : options.triggerAsyncId
    if (trigger !== undefined && (!Number.isSafeInteger(trigger) || trigger < -1)) {
      throw Object.assign(new RangeError('Invalid triggerAsyncId'), { code: 'ERR_INVALID_ASYNC_ID' })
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
    current = this.#frame
    try {
      notify('before', current.id)
      try {
        return Reflect.apply(fn, receiver, args)
      } finally {
        notify('after', current.id)
      }
    } finally {
      current = previous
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

class AsyncLocalStorage {
  #key = Symbol()
  #name
  #fallback
  constructor({ name = '', defaultValue } = {}) {
    this.#name = String(name)
    this.#fallback = defaultValue
  }
  get name() {
    return this.#name
  }
  disable() {
    current.stores = new Map(current.stores)
    current.stores.delete(this.#key)
    this.#key = Symbol()
  }
  enterWith(store) {
    current.stores = new Map(current.stores).set(this.#key, store)
  }
  getStore() {
    return current.stores.has(this.#key) ? current.stores.get(this.#key) : this.#fallback
  }
  run(store, fn, ...args) {
    const previous = current.stores
    this.enterWith(store)
    try {
      return fn(...args)
    } finally {
      current.stores = previous
    }
  }
  exit(fn, ...args) {
    return this.run(undefined, fn, ...args)
  }
  withScope(store) {
    const frame = current
    const previous = frame.stores
    this.enterWith(store)
    return {
      [Symbol.dispose]() {
        frame.stores = previous
      },
    }
  }
  static bind(fn) {
    return AsyncResource.bind(fn)
  }
  static snapshot() {
    return AsyncLocalStorage.bind((fn, ...args) => fn(...args))
  }
}

export const asyncHooks = {
  AsyncLocalStorage, AsyncResource,
  createHook: options => new AsyncHook(options),
  executionAsyncId: () => current.id,
  executionAsyncResource: () => current.owner,
  triggerAsyncId: () => current.trigger,
}
