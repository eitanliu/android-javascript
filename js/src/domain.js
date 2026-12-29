import events from './events'
import { asyncHooks, observeDomain } from './async-hooks'
import { constructorNames } from './properties'
import { failure } from './platform-operations'
import { resetCapture } from './session-process'

// 首次请求 domain 时才切换异常捕获规则。栈按异步资源保存，跨会话不共享。
export function domains(process) {
  let api
  return () => {
    if (api) return api
    if (process.hasUncaughtExceptionCaptureCallback()) {
      throw failure(Error, 'ERR_DOMAIN_CALLBACK_NOT_AVAILABLE',
        'A callback was registered through process.setUncaughtExceptionCaptureCallback(), which is mutually exclusive with using the `domain` module')
    }
    const requiredAt = new Error('require(`domain`) at this point').stack
    const stack = new asyncHooks.AsyncLocalStorage({ defaultValue: null })
    function active() {
      const current = stack.getStore()
      return current && current.at(-1)
    }
    function updateCapture() {
      resetCapture(process.report, stack.getStore()?.some(owner => owner.listenerCount('error') > 0))
    }
    class Domain extends events {
      constructor() {
        super()
        this.domain = null
        this.members = []
        // newListener 在监听器加入前触发，removeListener 在移除后触发。
        this.on('removeListener', updateCapture)
        this.on('newListener', updateCapture)
      }
      enter() {
        stack.enterWith([...(stack.getStore() ?? []), this])
        api.active = this
        updateCapture()
      }
      exit() {
        const current = stack.getStore()
        const index = current?.lastIndexOf(this) ?? -1
        if (index < 0) return
        stack.enterWith(current.slice(0, index))
        api.active = active()
        updateCapture()
      }
      add(member) {
        if (member.domain === this || member === this) return
        for (let node = this.domain; node; node = node.domain) if (node === member) return
        member.domain?.remove(member)
        Object.defineProperty(member, 'domain', { value: this, writable: true, configurable: true })
        this.members.push(member)
      }
      remove(member) {
        if (member.domain === this) member.domain = null
        const index = this.members.indexOf(member)
        if (index >= 0) this.members.splice(index, 1)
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
        if (error && (typeof error === 'object' || typeof error === 'function')) {
          Object.defineProperty(error, 'domain', { value: this, configurable: true, writable: true })
          error.domainThrown = true
        }
        this.exit()
        return this.emit('error', error)
      }
    }

    constructorNames({ Domain })
    Domain.prototype.members = undefined
    for (const key of ['enter', 'exit', 'add', 'remove', 'run', 'bind', 'intercept', '_errorHandler']) {
      Object.defineProperty(Domain.prototype, key, { enumerable: true })
    }
    events.usingDomains = true
    // 与原生一样，仅加载 domain 后切换 emit，保留之前已被使用方保存的函数。
    const dispatch = events.prototype.emit
    events.prototype.emit = function emit(...args) {
      return Reflect.apply(dispatch, this, args)
    }
    Object.defineProperty(process, 'domain', {
      configurable: true, enumerable: true, get: active,
      set(value) {
        stack.enterWith(value ? [value] : value === null ? null : [])
      },
    })
    process.setUncaughtExceptionCaptureCallback = function (fn) {
      const error = failure(Error, 'ERR_DOMAIN_CANNOT_SET_UNCAUGHT_EXCEPTION_CAPTURE',
        'The `domain` module is in use, which is mutually exclusive with calling process.setUncaughtExceptionCaptureCallback()')
      error.stack += '\n' + '-'.repeat(40) + '\n' + requiredAt
      throw error
    }
    const create = () => new Domain()
    api = {
      Domain, create, createDomain: create,
      active: null,
      get _stack() {
        return stack.getStore() ?? []
      },
    }
    observeDomain(() => {
      const previous = api.active
      api.active = active()
      if (previous || api.active) updateCapture()
    })
    return api
  }
}
