import events from './events'
import { asyncHooks } from './async-hooks'

// 首次请求 domain 时才切换异常捕获规则。栈按异步资源保存，跨会话不共享。
export function domains(process) {
  let api
  return () => {
    if (api) return api
    if (process.hasUncaughtExceptionCaptureCallback()) {
      throw Object.assign(new Error('An exception capture callback is already installed'), {
        code: 'ERR_DOMAIN_CALLBACK_NOT_AVAILABLE',
      })
    }
    const stack = new asyncHooks.AsyncLocalStorage({ defaultValue: null })
    function active() {
      const current = stack.getStore()
      return current && current.at(-1)
    }
    class Domain extends events {
      #members = []
      constructor() {
        super()
        this.domain = null
      }
      get members() {
        return this.#members
      }
      enter() {
        stack.enterWith([...(stack.getStore() ?? []), this])
      }
      exit() {
        const current = stack.getStore()
        const index = current?.lastIndexOf(this) ?? -1
        if (index >= 0) stack.enterWith(current.slice(0, index))
      }
      add(member) {
        if (member.domain === this || member === this) return
        for (let node = this.domain; node; node = node.domain) if (node === member) return
        member.domain?.remove(member)
        member.domain = this
        this.#members.push(member)
      }
      remove(member) {
        if (member.domain === this) member.domain = null
        const index = this.#members.indexOf(member)
        if (index >= 0) this.#members.splice(index, 1)
      }
      run(fn, ...args) {
        this.enter()
        const value = Reflect.apply(fn, this, args)
        this.exit()
        return value
      }
      bind(fn) {
        const owner = this
        function runBound(...args) {
          return owner.run(() => Reflect.apply(fn, this, args))
        }
        runBound.domain = owner
        return runBound
      }
      intercept(fn) {
        const owner = this
        return function runIntercepted(error, ...args) {
          if (error instanceof Error) {
            Object.assign(error, { domainBound: fn, domain: owner, domainThrown: false })
            owner.emit('error', error)
            return
          }
          return owner.run(() => Reflect.apply(fn, this, args))
        }
      }
      _errorHandler(error) {
        if (!this.listenerCount('error')) return false
        if (error && typeof error === 'object') Object.assign(error, { domain: this, domainThrown: true })
        this.exit()
        return this.emit('error', error)
      }
    }

    events.usingDomains = true
    Object.defineProperty(process, 'domain', {
      configurable: true, enumerable: true, get: active,
      set(value) {
        stack.enterWith(value ? [value] : value === null ? null : [])
      },
    })
    process.hasUncaughtExceptionCaptureCallback = () =>
      stack.getStore()?.some(owner => owner.listenerCount('error') > 0) ?? false
    process.setUncaughtExceptionCaptureCallback = () => {
      throw Object.assign(new Error('Cannot set exception capture after loading domain'), {
        code: 'ERR_DOMAIN_CANNOT_SET_UNCAUGHT_EXCEPTION_CAPTURE',
      })
    }
    const create = () => new Domain()
    api = {
      Domain, create, createDomain: create,
      get active() {
        return active()
      },
      get _stack() {
        return stack.getStore() ?? []
      },
    }
    return api
  }
}
