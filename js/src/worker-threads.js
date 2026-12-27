import path from 'path-browserify'
import { sessionBuiltin } from './bindings'
import EventEmitter from './events'
import { workerMessageErrors } from './event-target'
import { BroadcastChannel, MessageChannel, MessagePort, receiveMessageOnPort } from './message-channel'
import { moveMessagePortToContext } from './vm-ports'
import { pathModules } from './paths'
import { invalidArgumentType } from './platform-operations'
import { ResourceReference } from './resources'
import { diagnostics } from './channels'
import { loopSnapshot, utilizationFrom } from './diagnostics'
import { uncaught } from './session-process'
import { packWorkerData, unpackWorkerData } from './worker-data'
import { SharedLink } from './worker-memory'
import { installWorkerStdio, workerStdio } from './worker-stdio'
import { SHARE_ENV, workerEnvironment } from './worker-environment'
import { workerArguments, workerEnvironmentWarnings } from './startup-options'
import { inspectorPeer, loaderThread } from './worker-inspector'
import { isMarkedAsUntransferable, markAsUncloneable, markAsUntransferable, portTransfers } from './transfer'

function fileName(file, evaluate) {
  if (evaluate) {
    if (typeof file !== 'string') {
      throw Object.assign(new TypeError('The eval option requires a string'), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    return file
  }
  if (file instanceof URL) return file.protocol === 'data:' ? file.href : pathModules.url.fileURLToPath(file)
  if (typeof file !== 'string') invalidArgumentType('filename', 'of type string or an instance of URL', file)
  if (!/^(?:\/|\.\.?\/)/.test(file)) {
    throw Object.assign(new TypeError('Expected an absolute or relative worker path'), { code: 'ERR_WORKER_PATH' })
  }
  return path.resolve(process.cwd(), file)
}

function workerClass(request, enabled, environment, owner, variables) {
  let ordinal = 0
  const created = diagnostics.channel('worker_threads')
  return class Worker extends EventEmitter {
    #id
    #threadId
    #name
    #reference = new ResourceReference('Worker')
    #done = Promise.withResolvers()
    #shared = new SharedLink()
    #stdio
    #inspector
    #loop
    #online = false

    constructor(filename, options = {}, origin) {
      super()
      const entry = fileName(filename, options.eval)
      const name = options.name
      if (name && typeof name !== 'string') invalidArgumentType('options.name', 'of type string', name)
      if (options.argv != null && !Array.isArray(options.argv)) invalidArgumentType('options.argv', 'an instance of Array', options.argv)
      const execArgv = workerArguments(process, options.execArgv)
      const scriptEnv = options.env
      const shareEnv = scriptEnv === SHARE_ENV
      if (!shareEnv && scriptEnv != null && typeof scriptEnv !== 'object') {
        invalidArgumentType('options.env', 'of type object', scriptEnv)
      }
      if (!enabled) {
        throw Object.assign(new Error('Access to this API has been restricted. Use --allow-worker to manage permissions.'), {
          code: 'ERR_ACCESS_DENIED', permission: 'WorkerThreads', resource: '',
        })
      }
      this.#name = name ? name.trim() : 'WorkerThread'
      const argv = (options.argv ?? []).map(String)
      const source = shareEnv ? process.env : scriptEnv ?? process.env
      const env = Object.fromEntries(Object.entries(source).map(([key, value]) => [key, String(value)]))
      const warningOptions = workerEnvironmentWarnings(process, scriptEnv && !shareEnv ? env : undefined)
      const data = packWorkerData([options.workerData, environment], options.transferList, this.#shared)
      // 桥请求编号只在本 isolate 内唯一。配对父会话编号与本地创建序号，构造函数即可同步交付线程编号。
      const diagonal = owner + ordinal++
      this.#threadId = diagonal * (diagonal + 1) / 2 + owner + 1
      const start = request('worker', [origin === loaderThread ? 'startLoader' : 'start', {
        entry, evaluate: !!options.eval, name: this.#name, env, argv, data, pid: process.pid, stdin: !!options.stdin,
        threadId: this.#threadId, shareEnv, execArgv, warningOptions,
      }], data.buffers)
      if (shareEnv) variables.share()
      this.#id = start.id
      const eventLoopUtilization = (first, second) => utilizationFrom(this.#loop, first, second)
      Object.defineProperty(eventLoopUtilization, 'name', { value: 'bound eventLoopUtilization' })
      this.performance = { eventLoopUtilization }
      this.#stdio = workerStdio(request, this.#id, options)
      this.#reference.start()
      this.#listen(start.promise).catch(uncaught)
      // 公开线程同步发布诊断通知，随后在下一轮发出进程事件。加载器专用端口不能暴露给用户监听器。
      if (origin !== loaderThread) {
        process.nextTick(() => process.emit('worker', this))
        if (created.hasSubscribers) created.publish({ worker: this })
      }
    }

    get threadId() { return this.#id < 0 ? -1 : this.#threadId }
    get threadName() { return this.#id < 0 ? null : this.#name }
    get stdin() { return this.#stdio.stdin }
    get stdout() { return this.#stdio.stdout }
    get stderr() { return this.#stdio.stderr }
    // AndroidX 只配置整个 isolate 的堆，未提供 V8 各代、代码区或线程栈上限。
    get resourceLimits() { return {} }

    async #listen(start) {
      let status = 1
      try {
        await start
        while (true) {
          const packet = await request('worker', ['read', this.#id]).promise
          const { event, data, memory, buffers, environment: snapshot } = packet
          // 只接收宿主信封中的子会话计数。不从用户消息读取，也不根据父线程经过的时间推测忙闲。
          if (event === 'online') this.#online = true
          if (this.#online && Object.hasOwn(packet, 'loop')) {
            const { idle, active } = packet.loop ?? {}
            if (Number.isFinite(idle) && Number.isFinite(active) &&
                idle >= (this.#loop?.idle ?? 0) && active >= (this.#loop?.active ?? 0)) {
              this.#loop = { idle, active }
            }
          }
          variables.apply(snapshot)
          if (event === 'exit') {
            this.#shared.accept(memory)
            status = data
            break
          }
          try {
            if (event === 'online') this.emit('online')
            else if (event === 'inspector') {
              this.#inspector ??= inspectorPeer(this.#id)
              this.#inspector.processCommand(data)
            }
            else if (event === 'stdout' || event === 'stderr') this.#stdio.accept(event, buffers)
            else if (event === 'message') {
              if (data.addressFlush) this.#shared.addresses.read(data)
              else this.emit('message', unpackWorkerData(data, this.#shared, buffers))
            }
            else if (event === 'error') {
              const error = typeof data === 'string' ? new Error(data) : unpackWorkerData(data, undefined, buffers)
              if (typeof data?.code === 'string' && error instanceof Error) error.code = data.code
              this.emit('error', error)
            }
          } catch (error) {
            uncaught(error)
          }
        }
      } catch (error) {
        this.emit('error', error)
      } finally {
        // 最后一条消息已经派发。exit 监听器不能再收到消息，退出后也不保留用户闭包。
        try {
          this.removeAllListeners('message')
          this.removeAllListeners('messageerror')
        } finally {
          this.#inspector?.close()
          this.#stdio.close()
          this.#shared.close()
          this.#reference.stop()
          this.#id = -1
          this.#online = false
          this.#loop = undefined
          this.#done.resolve(status)
          try {
            this.emit('exit', status)
          } finally {
            this.removeAllListeners()
          }
        }
      }
    }

    postMessage(...args) {
      if (this.#id < 0) return
      if (!args.length) {
        throw Object.assign(new TypeError('Not enough arguments to MessagePort.postMessage'), { code: 'ERR_MISSING_ARGS' })
      }
      const [value, transfer] = args
      const data = packWorkerData(value, transfer, this.#shared)
      request('worker', ['post', this.#id, data], data.buffers).promise.then(
        updates => this.#shared.accept(updates),
        error => this.emit('messageerror', error),
      )
    }
    ref() { this.#reference.ref() }
    unref() { this.#reference.unref() }
    terminate(callback) {
      this.ref()
      if (typeof callback === 'function') {
        process.emitWarning(
          'Passing a callback to worker.terminate() is deprecated. It returns a Promise instead.',
          'DeprecationWarning', 'DEP0132',
        )
        if (this.#id >= 0) this.once('exit', code => callback(null, code))
      }
      if (this.#id < 0) return Promise.resolve()
      return request('worker', ['terminate', this.#id]).promise.then(() => this.#done.promise)
    }
    async [Symbol.asyncDispose]() {
      await this.terminate()
    }
  }
}

// 父端口复用本地消息队列和引用计数，宿主端口只承载序列化的数据。
function parentChannel(request, shared, variables) {
  const { port1, port2 } = new MessageChannel()
  // 等本轮其余监听器完成，再通过会话原有的未捕获异常流程决定是否终止 Worker。
  const { nextTick } = process
  workerMessageErrors.set(port1, error => nextTick(() => { throw error }))
  // 父端口绑定宿主读取循环，不能仅迁移会话内队列并留下失效的发送函数。
  portTransfers.set(port1, () => {
    throw new DOMException('Cannot transfer object of unsupported type.', 'DataCloneError')
  })
  let pending
  port1.postMessage = (...args) => {
    if (!args.length) {
      throw Object.assign(new TypeError('Not enough arguments to MessagePort.postMessage'), { code: 'ERR_MISSING_ARGS' })
    }
    const [value, transfer] = args
    const data = packWorkerData(value, transfer, shared)
    request('worker', ['send', data, loopSnapshot()], data.buffers).promise.then(updates => shared.accept(updates)).catch(uncaught)
    return true
  }
  function receive() {
    pending = request('worker', ['receive'])
    pending.promise.then(data => {
      variables.apply(data.environment)
      if (port2.postMessage(unpackWorkerData(data, shared))) receive()
    }).catch(uncaught)
  }
  port1.once('close', () => pending.cancel())
  receive()
  return port1
}

const upstream = new SharedLink()

const deliveryErrors = {
  SAME_THREAD: 'Cannot sent a message to the same thread',
  FAILED: 'Cannot find the destination thread or listener',
  ERRORED: 'The destination thread threw an error while processing the message',
  TIMEOUT: 'Sending a message to another thread timed out',
}

function deliveryError(status) {
  return Object.assign(new Error(deliveryErrors[status]), { code: 'ERR_WORKER_MESSAGING_' + status })
}

// 与 parentPort 的读取独立。接收请求不保持 Worker 存活，确认只等待同步监听器执行。
async function receiveRoutes(request, owner, variables) {
  while (true) {
    const { packet, source, token, buffers, environment } = await request('worker', ['receive', 'route']).promise
    variables.apply(environment)
    let status
    try {
      const value = unpackWorkerData(packet, undefined, buffers)
      status = owner.emit('workerMessage', value, source) ? 'DELIVERED' : 'FAILED'
    } catch {
      status = 'ERRORED'
    }
    await request('worker', ['routeAck', token, status]).promise
  }
}

function sender(request, current, enabled, variables) {
  return async function postMessageToThread(threadId, value, transferList, timeout) {
    if (typeof transferList === 'number' && timeout === undefined) {
      timeout = transferList
      transferList = undefined
    }
    if (timeout !== undefined) {
      if (typeof timeout !== 'number') invalidArgumentType('timeout', 'of type number', timeout)
      if (!(timeout >= 0)) {
        throw Object.assign(new RangeError('The value of "timeout" is out of range. It must be >= 0. Received ' + timeout), {
          code: 'ERR_OUT_OF_RANGE',
        })
      }
    }
    if (threadId === current) throw deliveryError('SAME_THREAD')
    if (!enabled || !Number.isSafeInteger(threadId) || threadId < 0) {
      throw deliveryError(timeout === 0 ? 'TIMEOUT' : 'FAILED')
    }
    const data = packWorkerData(value, transferList)
    const wait = Number.isFinite(timeout) ? Math.ceil(timeout) : null
    const { status, environment } = await request('worker', ['route', threadId, data, wait], data.buffers).promise
    variables.apply(environment)
    if (status !== 'DELIVERED') throw deliveryError(status)
  }
}

export async function workerThreads(request, system) {
  const worker = system.worker
  const initial = worker ? await request('worker', ['startup', loopSnapshot()]).promise : null
  const [workerData, environment] = worker ? unpackWorkerData(initial, upstream) : [null, new Map()]
  const variables = workerEnvironment(request, worker?.env ?? process.env)
  if (worker) {
    installWorkerStdio(request, worker.stdin)
    const script = worker.evaluate ? ['[worker eval]'] : worker.entry.startsWith('data:') ? [] : [worker.entry]
    process.argv = [process.execPath, ...script, ...worker.argv]
    if (worker.shareEnv) {
      variables.apply(initial.environment)
      variables.share()
    }
  }
  if (system.workerThreads) receiveRoutes(request, process, variables).catch(uncaught)
  return {
    isInternalThread: false, isMainThread: !worker,
    threadId: worker?.threadId ?? 0, threadName: worker?.name ?? '',
    parentPort: worker ? parentChannel(request, upstream, variables) : null, workerData, SHARE_ENV,
    resourceLimits: {}, BroadcastChannel, MessageChannel, MessagePort, receiveMessageOnPort, moveMessagePortToContext,
    isMarkedAsUntransferable, markAsUncloneable, markAsUntransferable,
    postMessageToThread: sender(request, worker?.threadId ?? 0, system.workerThreads, variables),
    Worker: workerClass(request, system.workerThreads, environment, worker?.routeOwner ?? 0, variables),
    setEnvironmentData(key, value) {
      if (value === undefined) environment.delete(key)
      else environment.set(key, value)
    },
    getEnvironmentData: key => environment.get(key),
  }
}

// 等待脚本同步部分和已引用资源都结束。再让出一轮，保留最后一个回调触发的微任务和消息。
export function waitForIdle(request) {
  return new Promise(resolve => {
    let scheduled = false
    function check() {
      if (scheduled || request.resources().length) return
      scheduled = true
      setImmediate(() => {
        scheduled = false
        if (request.resources().length) return
        ResourceReference.onIdle = request.onIdle = undefined
        resolve()
      })
    }
    ResourceReference.onIdle = request.onIdle = check
    check()
  })
}

export async function startWorker(worker, request, loader) {
  delete globalThis.startWorker
  const failure = Promise.withResolvers()
  uncaught.onFatal = failure.reject
  async function run() {
    if (worker.evaluate) await globalThis.evaluateScript(worker.entry, true)
    else if (worker.entry.startsWith('data:')) await loader.runData(worker.entry)
    else await sessionBuiltin('node:module').runMain(worker.entry)
    await waitForIdle(request)
    const final = packWorkerData(null, [], upstream)
    if (final.addresses) {
      // 复用有序消息队列，在 exit 前合并最后一批规则，不触发父端的用户消息事件。
      final.addressFlush = true
      await request('worker', ['send', final, loopSnapshot()]).promise
    } else if (final.memory) await request('worker', ['flush', final]).promise
    return process.exitCode ?? 0
  }
  try {
    return await Promise.race([run(), failure.promise])
  } catch (error) {
    const failure = packWorkerData(error)
    // 未捕获的错误要保留公开错误码。普通 postMessage 继续使用结构化克隆的 Error 语义。
    const code = error instanceof Error && Object.getOwnPropertyDescriptor(error, 'code')?.value
    if (typeof code === 'string') failure.code = code
    await request('worker', ['failure', failure, loopSnapshot()], failure.buffers).promise
    return 1
  }
}
