import { uncaught } from './session-process'

export const SHARE_ENV = Symbol.for('nodejs.worker_threads.SHARE_ENV')

// 每个 isolate 只安装一个脚本环境。异步通知可合并，消息和退出事件携带最新快照；
// 两个 isolate 同时执行同步代码时，不能保证下一条指令已看到对方的写入。
export function workerEnvironment(request, initial) {
  const values = Object.assign(Object.create(null), initial)
  const pending = new Map()
  let latest
  let sharing = false

  function apply(snapshot) {
    if (!snapshot) return
    if (!latest || snapshot.revision > latest.revision) latest = snapshot
    // 较早的在途通知不能覆盖本端尚未得到确认的同名写入。
    for (const key of Object.keys(values)) {
      if (!pending.has(key) && !Object.hasOwn(latest.values, key)) delete values[key]
    }
    for (const [key, value] of Object.entries(latest.values)) {
      if (!pending.has(key)) values[key] = value
    }
  }

  async function listen() {
    while (true) apply(await request('worker', ['receive', 'environment']).promise)
  }

  function share() {
    if (sharing) return
    sharing = true
    listen().catch(uncaught)
    const exit = request.exit
    request.exit = (code, signal, trace) => {
      if (signal || !pending.size) return exit(code, signal, trace)
      Promise.allSettled(pending.values()).then(() => exit(code, signal, trace))
    }
  }

  function change(key, value) {
    if (value === null) delete values[key]
    else values[key] = value
    if (!sharing) return
    const task = request('worker', ['envChange', key, value]).promise
    pending.set(key, task)
    task.then(snapshot => {
      if (pending.get(key) === task) pending.delete(key)
      apply(snapshot)
    }, error => {
      if (pending.get(key) === task) pending.delete(key)
      uncaught(error)
    })
  }

  function nameOf(key) {
    return `${key}`.split('\0', 1)[0]
  }

  function assign(key, value) {
    const name = nameOf(key)
    const text = nameOf(value)
    if (name && !name.includes('=')) change(name, text)
    return true
  }

  process.env = new Proxy(values, {
    get(target, key) {
      return target[typeof key === 'symbol' ? key : nameOf(key)]
    },
    set(target, key, value) {
      return assign(key, value)
    },
    deleteProperty(target, key) {
      if (typeof key !== 'symbol') change(nameOf(key), null)
      return true
    },
    defineProperty(target, key, descriptor) {
      const accessor = 'get' in descriptor || 'set' in descriptor
      if (accessor || !descriptor.configurable || !descriptor.writable || !descriptor.enumerable || !('value' in descriptor)) {
        const message = accessor ? "'process.env' does not accept an accessor(getter/setter) descriptor"
          : "'process.env' only accepts a configurable, writable, and enumerable data descriptor"
        throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_OBJECT_DEFINE_PROPERTY' })
      }
      return assign(key, descriptor.value)
    },
  })
  return { apply, share }
}
