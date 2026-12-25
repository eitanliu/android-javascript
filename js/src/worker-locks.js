import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { diagnostics } from './channels'
import { addAbortListener } from './event-target'

const create = Symbol()

function unsupported(message) {
  throw new DOMException(message, 'NotSupportedError')
}

function aborted() {
  return new DOMException('The operation was aborted', 'AbortError')
}

function publish(event, detail) {
  const channel = diagnostics.channel('locks.request.' + event)
  if (channel.hasSubscribers) channel.publish(detail)
}

class Lock {
  #name
  #mode
  constructor(token = undefined, name, mode) {
    if (token !== create) throw new TypeError('Illegal constructor')
    this.#name = name
    this.#mode = mode
  }
  get name() { return this.#name }
  get mode() { return this.#mode }
}

class LockManager {
  #send
  #id = 0
  #client

  constructor(token = undefined, send, client) {
    if (token !== create) throw new TypeError('Illegal constructor')
    this.#send = send
    this.#client = client
  }

  async request(name, options, callback = undefined) {
    if (callback === undefined) {
      callback = options
      options = undefined
    }
    name = '' + name
    if (typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
    if (typeof options === 'function') options = undefined
    if (options != null && typeof options !== 'object') {
      throw Object.assign(new TypeError('Value cannot be converted to a dictionary'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    const inputMode = options?.mode
    const mode = inputMode === undefined ? 'exclusive' : String(inputMode)
    const ifAvailable = !!options?.ifAvailable
    const steal = !!options?.steal
    const signal = options?.signal
    if (mode !== 'exclusive' && mode !== 'shared') {
      throw Object.assign(new TypeError("mode '" + mode + "' is not a valid enum value of type LockMode."), {
        code: 'ERR_INVALID_ARG_VALUE',
      })
    }
    if (signal !== undefined) {
      if (!signal || typeof signal !== 'object') {
        throw Object.assign(new TypeError('signal is not an object.'), { code: 'ERR_INVALID_ARG_TYPE' })
      }
      if (typeof signal?.aborted !== 'boolean') invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
      signal.throwIfAborted()
    }
    if (name.startsWith('-')) unsupported('Lock name may not start with hyphen')
    if (ifAvailable && steal) unsupported('ifAvailable and steal are mutually exclusive')
    if (steal && mode === 'shared') unsupported('mode: "shared" and steal are mutually exclusive')
    if (signal && (steal || ifAvailable)) unsupported('signal cannot be used with steal or ifAvailable')

    const id = ++this.#id
    const info = { name, mode }
    publish('start', info)
    let error
    let acquired = false
    let listener
    let cancellation
    try {
      const grant = this.#send('request', id, name, mode, ifAvailable, steal, this.#client)
      if (signal) {
        listener = addAbortListener(signal, () => {
          cancellation = this.#send('release', id)
        })
      }
      acquired = await grant
      listener?.[Symbol.dispose]()
      if (signal?.aborted) throw signal.reason ?? aborted()
      if (!acquired) {
        publish('miss', info)
        return await callback(null)
      }
      publish('grant', info)
      // 抢占只拒绝锁请求，不能中断已经执行的用户代码。旧请求释放时由宿主按所属会话和序号核实。
      const revoked = this.#send('watch', id).then(stolen => {
        if (stolen) throw aborted()
      })
      const work = Promise.resolve().then(() => callback(new Lock(create, name, mode)))
      return await Promise.race([work, revoked])
    } catch (failure) {
      error = failure
      throw failure
    } finally {
      listener?.[Symbol.dispose]()
      if (cancellation) await cancellation
      else if (acquired) await this.#send('release', id)
      publish('end', { name, mode, ifAvailable, steal, error })
    }
  }

  async query() {
    return this.#send('query')
  }
}

constructorNames({ Lock, LockManager }, true)
for (const name of ['name', 'mode']) Object.defineProperty(Lock.prototype, name, { enumerable: true })
for (const name of ['request', 'query']) Object.defineProperty(LockManager.prototype, name, { enumerable: true })

export function workerLocks(request, threadId = 0) {
  const send = (...args) => request('worker', ['lock', ...args]).promise
  return new LockManager(create, send, 'node-' + process.pid + '-' + threadId)
}
