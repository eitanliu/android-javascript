import EventEmitter from './events'
import { failure, invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { consoleMessage, inspectorConsole, subscribeConsole } from './inspector-console'
import { commandError, parameter, RemoteValues } from './inspector-values'
import { vm } from './vm'
import { LocalEvents, Network, NetworkResources, DOMStorage } from './inspector-events'
import { connectMainInspector, isInspectorWorker } from './worker-inspector'

const evaluate = globalThis.eval
const { Script } = vm
const contextId = 1
let nextScript = 0

function fail(code, message) {
  throw failure(Error, code, message)
}

function remoteError(error) {
  if (error instanceof Error) return error
  return Object.assign(new Error(error?.message ?? 'Session was closed'), {
    code: error?.code ?? 'ERR_INSPECTOR_CLOSED',
  })
}

function checkContext(params) {
  const id = params.contextId ?? params.executionContextId
  if (id !== undefined && !Number.isInteger(id)) throw commandError('Invalid parameters', -32602)
  if (id !== undefined && id !== contextId || params.uniqueContextId !== undefined) {
    throw commandError('Cannot find context with specified id')
  }
}

function validateExecution(params) {
  checkContext(params)
  for (const flag of ['awaitPromise', 'returnByValue', 'generatePreview']) {
    if (params[flag] !== undefined) parameter(params[flag], 'boolean')
  }
  if (params.objectGroup !== undefined) parameter(params.objectGroup)
  // 当前会话不提供独立的执行中断或副作用检查，不能忽略这些约束后直接运行表达式。
  if (params.timeout !== undefined || params.throwOnSideEffect || params.replMode || params.includeCommandLineAPI ||
      params.serializationOptions || params.allowUnsafeEvalBlockedByCSP === false) {
    throw commandError('Unsupported evaluation options in this JavaScript session')
  }
}

// 等待脚本 Promise 的处理器只捕获可清空的任务槽，断开后不再保留会话或用户回调。
function observe(promise, task) {
  Promise.prototype.then.call(promise,
    value => task.settle?.(value, false),
    error => task.settle?.(error, true))
}

class Session extends EventEmitter {
  #values
  #main
  #unsubscribe
  #runtimeEnabled = false
  #consoleEnabled = false
  #messages = []
  #pending = new Map()
  #scripts = new Map()
  #events

  connect() {
    if (this.#values || this.#main) fail('ERR_INSPECTOR_ALREADY_CONNECTED', 'The inspector session is already connected')
    const store = this.#values = new RemoteValues()
    this.#events = new LocalEvents((method, params) => {
      if (store === this.#values) this.#notify(method, params)
    })
    // 回放范围仅限当前连接的存续期，断开后不会向新连接泄露此前的控制台数据。
    this.#unsubscribe = subscribeConsole((type, values, timestamp, context) => {
      if (store !== this.#values) return
      if (type === 'clear') this.#discardMessages()
      const entry = { type, values: values.slice(), timestamp, context }
      this.#messages.push(entry)
      if (this.#consoleEnabled) this.#sendMessage(entry)
      if (store === this.#values && this.#runtimeEnabled) this.#sendArguments(entry)
    })
  }

  connectToMainThread() {
    if (!isInspectorWorker()) fail('ERR_INSPECTOR_NOT_WORKER', 'Current thread is not a worker')
    if (this.#values || this.#main) fail('ERR_INSPECTOR_ALREADY_CONNECTED', 'The inspector session is already connected')
    // 每次握手使用独立的连接身份，旧连接的回包不能影响重连后的订阅或命令。
    const state = this.#main = {}
    try {
      state.channel = connectMainInspector(
        notification => queueMicrotask(() => {
          if (this.#main === state) this.#notify(notification.method, notification.params)
        }),
        error => this.#closeMain(state, error),
      )
    } catch (error) {
      this.#main = undefined
      throw error
    }
  }

  #closeMain(state, error) {
    if (state !== this.#main) return
    this.#main = undefined
    for (const [task, finish] of this.#pending) {
      task.settle = undefined
      process.nextTick(finish, remoteError(error))
    }
    this.#pending.clear()
  }

  #postMain(state, method, input, finish) {
    const task = {}
    task.settle = (error, value) => {
      if (!this.#pending.delete(task)) return
      task.settle = undefined
      finish(error ? remoteError(error) : null, value)
    }
    this.#pending.set(task, finish)
    try {
      state.channel.post(method, input, (error, value) => {
        queueMicrotask(() => task.settle?.(error, value))
      })
    } catch (error) {
      this.#pending.delete(task)
      task.settle = undefined
      throw error
    }
  }

  disconnect() {
    const state = this.#main
    if (state) {
      this.#closeMain(state)
      state.channel.disconnect()
      return
    }
    if (!this.#values) return
    this.#disable()
    this.#consoleEnabled = false
    this.#unsubscribe()
    this.#unsubscribe = undefined
    this.#messages.length = 0
    this.#events.disconnect()
    this.#events = undefined
    this.#values.clear()
    this.#values = undefined
    const pending = [...this.#pending]
    this.#pending.clear()
    for (const [task, finish] of pending) {
      task.settle = undefined
      finish(commandError('Execution context was destroyed.'))
    }
  }

  #notify(method, params) {
    const store = this.#values ?? this.#main
    const notification = { method, params }
    try {
      this.emit(method, notification)
      if (store === (this.#values ?? this.#main)) this.emit('inspectorNotification', notification)
    } catch (error) {
      process.emitWarning(error)
    }
  }

  #sendMessage({ type, values }) {
    const store = this.#values
    const message = consoleMessage(type, values)
    if (store === this.#values) this.#notify('Console.messageAdded', { message })
  }

  #sendArguments({ type, values, timestamp, context }) {
    const store = this.#values
    const params = {
      type, timestamp, executionContextId: contextId,
      args: values.map(value => store.encode(value, { objectGroup: 'console', generatePreview: true })),
    }
    if (context) params.context = context
    if (store === this.#values) this.#notify('Runtime.consoleAPICalled', params)
  }

  #discardMessages() {
    this.#messages.length = 0
    this.#values.releaseGroup('console')
  }

  #enableConsole() {
    if (this.#consoleEnabled) return
    const store = this.#values
    this.#consoleEnabled = true
    for (const entry of this.#messages.slice()) {
      if (!this.#consoleEnabled || store !== this.#values) break
      this.#sendMessage(entry)
    }
  }

  #enable() {
    if (this.#runtimeEnabled) return
    const store = this.#values
    this.#runtimeEnabled = true
    const previous = this.#messages.slice()
    this.#notify('Runtime.executionContextCreated', {
      context: { id: contextId, origin: '', name: process.title + '[' + process.pid + ']', auxData: { isDefault: true } },
    })
    for (const entry of previous) {
      if (!this.#runtimeEnabled || store !== this.#values) break
      this.#sendArguments(entry)
    }
  }

  #disable() {
    this.#runtimeEnabled = false
    this.#scripts.clear()
  }

  #answer(value, options, finish) {
    const store = this.#values
    if (!options.awaitPromise) return { result: store.encode(value, options) }
    const promise = Promise.resolve(value)
    if (store !== this.#values) throw commandError('Execution context was destroyed.')
    const task = {}
    task.settle = (result, failed) => {
      if (!this.#pending.delete(task)) return
      task.settle = undefined
      try {
        finish(null, failed ? store.exception(result, options, true) : { result: store.encode(result, options) })
      } catch (error) {
        finish(error)
      }
    }
    observe(promise, task)
    this.#pending.set(task, finish)
  }

  #execute(params, finish, call) {
    validateExecution(params)
    const store = this.#values
    let value
    if (call) {
      const declaration = parameter(params.functionDeclaration)
      if (params.objectId === undefined && params.executionContextId === undefined) {
        throw commandError('Either objectId or executionContextId or uniqueContextId must be specified', -32602)
      }
      if (params.arguments !== undefined && !Array.isArray(params.arguments)) throw commandError('Invalid parameters', -32602)
      const receiver = params.objectId === undefined ? { value: globalThis } : store.lookup(params.objectId)
      const args = (params.arguments ?? []).map(input => store.argument(input))
      params.objectGroup ??= receiver.group
      let method
      try {
        method = evaluate('(' + declaration + '\n)')
      } catch (error) {
        return store.exception(error, params)
      }
      if (typeof method !== 'function') throw commandError('Given expression does not evaluate to a function')
      try {
        value = Reflect.apply(method, receiver.value, args)
      } catch (error) {
        return store.exception(error, params)
      }
    } else {
      const expression = parameter(params.expression)
      try {
        // 间接求值只使用当前脚本全局环境，不提供加载器、宿主端口或其他会话的额外引用。
        value = evaluate(expression)
      } catch (error) {
        return store.exception(error, params)
      }
    }
    if (store !== this.#values) throw commandError('Execution context was destroyed.')
    return this.#answer(value, params, finish)
  }

  // 与 node:vm 复用当前会话内的语法检查和脚本执行。保存的脚本只能由原连接运行一次。
  #compile(params) {
    const expression = parameter(params.expression)
    const filename = parameter(params.sourceURL)
    const persist = parameter(params.persistScript, 'boolean')
    if (!this.#runtimeEnabled) throw commandError('Runtime agent is not enabled')
    checkContext(params)
    let script
    try {
      script = new Script(expression, { filename })
    } catch (error) {
      const { exceptionDetails } = this.#values.exception(error, params)
      if (error.loc) {
        exceptionDetails.lineNumber = error.loc.line - 1
        exceptionDetails.columnNumber = error.loc.column
      }
      return { exceptionDetails }
    }
    if (!persist) return {}
    const scriptId = String(++nextScript)
    this.#scripts.set(scriptId, script)
    return { scriptId }
  }

  #run(params, finish) {
    const id = parameter(params.scriptId)
    if (!this.#runtimeEnabled) throw commandError('Runtime agent is not enabled')
    validateExecution(params)
    const script = this.#scripts.get(id)
    if (!script) throw commandError('No script with given id')
    this.#scripts.delete(id)
    const store = this.#values
    let value
    try {
      value = script.runInThisContext()
    } catch (error) {
      return store.exception(error, params)
    }
    if (store !== this.#values) throw commandError('Execution context was destroyed.')
    return this.#answer(value, params, finish)
  }

  #command(method, params, finish) {
    const store = this.#values
    switch (method) {
      case 'Runtime.enable':
        this.#enable()
        break
      case 'Runtime.disable':
        this.#disable()
        break
      case 'Runtime.runIfWaitingForDebugger':
        // 本地会话已经处于运行状态，尚未等待调试器时该命令直接确认。
        break
      case 'Runtime.evaluate':
        return this.#execute(params, finish, false)
      case 'Runtime.callFunctionOn':
        return this.#execute(params, finish, true)
      case 'Runtime.compileScript':
        return this.#compile(params)
      case 'Runtime.runScript':
        return this.#run(params, finish)
      case 'Runtime.getProperties':
        return store.properties(params)
      case 'Runtime.awaitPromise': {
        validateExecution(params)
        const { value, group } = store.lookup(params.promiseObjectId)
        if (!(value instanceof Promise)) throw commandError('Could not find promise with given id')
        return this.#answer(value, { ...params, objectGroup: group, awaitPromise: true }, finish)
      }
      case 'Runtime.releaseObject':
        store.release(params.objectId)
        break
      case 'Runtime.releaseObjectGroup':
        store.releaseGroup(params.objectGroup)
        break
      case 'Runtime.discardConsoleEntries':
        this.#discardMessages()
        break
      case 'Console.enable':
        this.#enableConsole()
        break
      case 'Console.disable':
        this.#consoleEnabled = false
        break
      default:
        return this.#events.command(method, params)
    }
    return {}
  }

  post(method, params, callback) {
    if (typeof method !== 'string') invalidArgumentType('method', 'of type string', method)
    if (!callback && typeof params === 'function') {
      callback = params
      params = undefined
    }
    if (params && (typeof params !== 'object' || Array.isArray(params))) invalidArgumentType('params', 'of type object', params)
    if (callback && typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
    const main = this.#main
    if (!this.#values && !main) fail('ERR_INSPECTOR_NOT_CONNECTED', 'Session is not connected')
    // 通过 JSON 值传递参数，调用方持有的对象只有使用会话返回的 objectId 才能按引用访问。
    const input = JSON.parse(JSON.stringify(params || {}))
    const finish = (error, result) => {
      if (!callback) return
      try {
        if (error) callback(main || error.code === 'ERR_INSPECTOR_COMMAND' ? error : commandError('Internal error', -32603))
        else callback(null, result)
      } catch (failure) {
        process.emitWarning(failure)
      }
    }
    if (main) {
      if (main !== this.#main) fail('ERR_INSPECTOR_NOT_CONNECTED', 'Session is not connected')
      return this.#postMain(main, method, input, finish)
    }
    try {
      const result = this.#command(method, input, finish)
      if (result !== undefined) finish(null, result)
    } catch (error) {
      finish(error)
    }
  }
}

class PromiseSession extends Session {}
const postCommand = Session.prototype.post
PromiseSession.prototype.post = function post(method, params, callback) {
  return new Promise((resolve, reject) => {
    // 与 promisify 一样将回调追加在实际参数之后，不能丢掉调用方提供的第三个参数。
    postCommand.call(this, ...arguments, (error, result) => {
      if (error) reject(error)
      else resolve(result)
    })
  })
}
constructorNames({ Session })
constructorNames({ Session: PromiseSession })

export const inspector = {
  Session,
  console: inspectorConsole,
  Network, NetworkResources, DOMStorage,
  url() {
    // 本地会话没有 WebSocket 调试端点。
    return undefined
  },
  waitForDebugger() {
    fail('ERR_INSPECTOR_NOT_ACTIVE', 'Inspector is not active')
  },
}
export const inspectorPromises = { ...inspector, Session: PromiseSession }
