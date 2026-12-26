import { loaderThread } from './worker-inspector'

// 这个入口通过 Worker 的 eval 选项在独立系统会话运行。所有依赖由该会话提供，
// 不捕获父加载器中的对象，也不在父线程执行注册的钩子源码。
function hookThread(load, importModule) {
  const threads = load('node:worker_threads')
  const port = threads.parentPort
  if (threads.isMainThread || !port) throw new Error('A dedicated module worker is required')
  // 父端口只用于加载器协议，不向钩子模块暴露控制通道。
  threads.parentPort = null
  threads.isInternalThread = true
  threads.workerData = null
  const modules = new Map()
  const hooks = []
  const waiting = new Map()
  let sequence = 0
  const send = port.postMessage.bind(port)
  const fail = (code, message, Type = TypeError) => Object.assign(new Type(message), { code })

  // 内存卷属于调用会话。按注册时解析出的依赖关系加载其快照，不把源码写入子会话文件系统。
  load('node:module').registerHooks({
    resolve(specifier, context, next) {
      const url = modules.get(context.parentURL)?.links.get(specifier) ?? specifier
      const entry = modules.get(url)
      if (!entry) return next(specifier, context)
      return { url, format: entry.format, shortCircuit: true }
    },
    load(url, context, next) {
      const entry = modules.get(url)
      if (!entry) return next(url, context)
      return { format: entry.format, source: entry.source, shortCircuit: true }
    },
  })

  async function install({ specifier, parentURL, address, records, data }) {
    for (const record of records) {
      record.links = new Map(record.links)
      modules.set(record.url, record)
    }
    // 新的注册也要经过此前已完成初始化的钩子。当前注册成功以前不参与自己的加载链。
    if (hooks.length || !address) {
      const context = { parentURL, conditions: ['node', 'import', 'module-sync'], importAttributes: {} }
      const resolved = await dispatch(hooks.length - 1, 'resolve', specifier, context)
      address = resolved.url
      const result = await dispatch(hooks.length - 1, 'load', address, {
        format: resolved.format, importAttributes: resolved.importAttributes ?? {},
      })
      if (!address.startsWith('node:')) {
        modules.set(address, {
          source: result.source,
          format: result.format ?? resolved.format,
          links: modules.get(address)?.links ?? new Map(),
        })
      }
    }
    const api = await importModule(address)
    const { initialize } = api
    if (initialize !== undefined) await initialize(data)
    hooks.push(api)
  }

  function fallback(action, input, context) {
    const id = ++sequence
    const result = Promise.withResolvers()
    waiting.set(id, result)
    try {
      send({ next: id, action, input, context })
    } catch (error) {
      waiting.delete(id)
      throw error
    }
    return result.promise
  }

  async function dispatch(index, action, input, context) {
    if (typeof input !== 'string') throw fail('ERR_INVALID_ARG_TYPE', 'Expected a string module specifier')
    while (index >= 0 && hooks[index][action] === undefined) index--
    if (index < 0) return fallback(action, input, context)
    const callback = hooks[index][action]
    let delegated = false
    const result = await callback(input, context, (next, extra) => {
      delegated = true
      return dispatch(index - 1, action, next, { ...context, ...extra })
    })
    if (!result || typeof result !== 'object') throw fail('ERR_INVALID_RETURN_VALUE', 'Expected a hook result object')
    if (!delegated && result.shortCircuit !== true) {
      throw fail('ERR_LOADER_CHAIN_INCOMPLETE', action + ' must call the next hook or return shortCircuit: true', Error)
    }
    if (action === 'resolve' && (typeof result.url !== 'string' || !URL.canParse(result.url))) {
      throw fail('ERR_INVALID_RETURN_PROPERTY_VALUE', 'Expected a URL from resolve')
    }
    return result
  }

  let installing = Promise.resolve()
  port.on('message', message => {
    const { id, action, input, context, reply, error, value } = message
    if (reply !== undefined) {
      const request = waiting.get(reply)
      waiting.delete(reply)
      if (error) request.reject(Object.assign(new Error(error.message), error))
      else request.resolve(value)
      return
    }
    // 只串行化注册。同一钩子的多个请求可以各自等待 next，不阻塞其它请求的回包。
    let job
    if (action === 'register') {
      job = installing.then(() => install(input))
      installing = job.catch(() => {})
    } else {
      job = installing.then(() => dispatch(hooks.length - 1, action, input, context))
    }
    job.then(value => send({ id, value })).catch(reason => {
      // 保留 throw 的原始值和错误的自定义字段。不可克隆的字段不能让调用方永久等待。
      try {
        if (!(reason instanceof Error)) return send({ id, thrown: reason })
        const { name, message, stack, code } = reason
        const error = { name, message, stack, fields: { ...reason } }
        if (code !== undefined) error.fields.code = code
        if (Object.hasOwn(reason, 'cause')) error.cause = reason.cause
        send({ id, error })
      } catch {
        send({ id, error: { name: 'Error', message: 'Loader error could not be cloned', fields: {} } })
      }
    })
  })
}

function restoreError(details) {
  const types = { __proto__: null, TypeError, SyntaxError, RangeError, ReferenceError, Error }
  const name = typeof details.name === 'string' ? details.name : 'Error'
  const Type = types[name] ?? Error
  const error = new Type(typeof details.message === 'string' ? details.message : '', details)
  if (name !== error.name) error.name = name
  if (typeof details.stack === 'string') error.stack = details.stack
  for (const [key, value] of Object.entries(details.fields)) {
    Object.defineProperty(error, key, { value, enumerable: true, writable: true, configurable: true })
  }
  return error
}

export function hookWorker(Worker, delegate) {
  const source = '(' + hookThread.toString() + ')(require, name => import(name))'
  const thread = new Worker(source, { eval: true, name: 'ModuleLoader' }, loaderThread)
  let sequence = 0
  let stopped
  const pending = new Map()
  function stop(error) {
    stopped ??= error
    for (const request of pending.values()) request.reject(stopped)
    pending.clear()
    thread.unref()
  }
  function terminate(error) {
    if (stopped) return
    stop(error)
    thread.terminate().catch(() => {})
    thread.unref()
  }
  thread.on('error', terminate)
  thread.on('messageerror', terminate)
  thread.once('exit', code => stop(Object.assign(new Error('Loader worker exited: ' + code), {
    code: 'ERR_WORKER_NOT_RUNNING',
  })))
  thread.on('message', message => {
    const { next, action, input, context, id, value, error } = message
    if (next !== undefined) {
      try {
        thread.postMessage({ reply: next, value: delegate(action, input, context) })
      } catch (failure) {
        const { name, message, code } = failure
        thread.postMessage({ reply: next, error: { name, message, code } })
      }
      return
    }
    const request = pending.get(id)
    if (!request) return
    pending.delete(id)
    if (!pending.size) thread.unref()
    if (Object.hasOwn(message, 'thrown')) request.reject(message.thrown)
    else if (error) request.reject(restoreError(error))
    else request.resolve(value)
  })
  thread.unref()
  function call(action, input, context, transfer) {
    if (stopped) throw stopped
    const id = ++sequence
    const request = Promise.withResolvers()
    // 先让端口同步执行结构化克隆校验，失败时不留下等待中的请求。
    thread.postMessage({ id, action, input, context }, transfer)
    pending.set(id, request)
    thread.ref()
    return request.promise
  }
  call.terminate = terminate
  return call
}
