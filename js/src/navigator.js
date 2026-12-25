import { constructorNames } from './properties'

const initialize = Symbol()
let locks

export function installNavigatorLocks(manager) {
  locks = manager
}

class Navigator {
  #parallelism
  #languages
  #userAgent
  #platform

  constructor(token = undefined, system) {
    if (token !== initialize) throw Object.assign(new TypeError('Illegal constructor'), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
    this.#parallelism = system.parallelism
    this.#platform = 'Android ' + system.arch
    // 仅在会话开启 Node 发行信息兼容时采用其主版本，默认保留 Android 运行库身份。
    this.#userAgent = system.version ? 'Node.js/' + system.version.slice(1).split('.')[0] : 'android-javascript'
  }

  get hardwareConcurrency() {
    return this.#parallelism
  }

  get locks() {
    if (!(#platform in this)) throw new TypeError('Illegal invocation')
    return locks
  }

  get language() {
    if (!(#languages in this)) throw new TypeError('Illegal invocation')
    return globalThis.Intl?.DateTimeFormat?.().resolvedOptions().locale || 'en-US'
  }

  get languages() {
    return this.#languages ??= Object.freeze([this.language])
  }

  get userAgent() {
    return this.#userAgent
  }

  get platform() {
    return this.#platform
  }
}

constructorNames({ Navigator })
for (const name of ['hardwareConcurrency', 'language', 'languages', 'userAgent', 'platform', 'locks']) {
  Object.defineProperty(Navigator.prototype, name, { enumerable: true })
}

export function installNavigator(system) {
  if ('navigator' in globalThis || 'Navigator' in globalThis) return
  let current
  const binding = {
    get navigator() {
      return current ??= new Navigator(initialize, system)
    },
  }
  Object.defineProperties(globalThis, {
    Navigator: { value: Navigator, configurable: true, writable: true },
    navigator: Object.getOwnPropertyDescriptor(binding, 'navigator'),
  })
}
