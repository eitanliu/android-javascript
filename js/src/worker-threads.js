import path from 'path-browserify'
import EventEmitter from './events'
import { BroadcastChannel, MessageChannel, MessagePort, receiveMessageOnPort } from './message-channel'
import { pathModules } from './paths'
import { invalidArgumentType } from './platform-operations'
import { ResourceReference } from './resources'
import { uncaught } from './session-process'
import { packWorkerData, unpackWorkerData } from './worker-data'
import { SharedLink } from './worker-memory'
import { installWorkerStdio, workerStdio } from './worker-stdio'
import { isMarkedAsUntransferable, markAsUncloneable, markAsUntransferable, portTransfers } from './transfer'

function fileName(file, evaluate) {
  if (evaluate) {
    if (typeof file !== 'string') {
      throw Object.assign(new TypeError('The eval option requires a string'), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    return file
  }
  if (file instanceof URL) return pathModules.url.fileURLToPath(file)
  if (typeof file !== 'string') invalidArgumentType('filename', 'of type string or an instance of URL', file)
  if (!/^(?:\/|\.\.?\/)/.test(file)) {
    throw Object.assign(new TypeError('Expected an absolute or relative worker path'), { code: 'ERR_WORKER_PATH' })
  }
  return path.resolve(process.cwd(), file)
}

function workerClass(request, enabled, environment) {
  return class Worker extends EventEmitter {
    #id
    #name
    #reference = new ResourceReference('Worker')
    #done = Promise.withResolvers()
    #shared = new SharedLink()
    #stdio

    constructor(filename, options = {}) {
      super()
      const entry = fileName(filename, options.eval)
      if (options.name != null && typeof options.name !== 'string') invalidArgumentType('options.name', 'of type string', options.name)
      if (options.argv != null && !Array.isArray(options.argv)) invalidArgumentType('options.argv', 'an instance of Array', options.argv)
      if (options.env != null && typeof options.env !== 'object') invalidArgumentType('options.env', 'of type object', options.env)
      if (!enabled) {
        throw Object.assign(new Error('Access to this API has been restricted. Use --allow-worker to manage permissions.'), {
          code: 'ERR_ACCESS_DENIED', permission: 'WorkerThreads', resource: '',
        })
      }
      this.#name = options.name?.trim() || 'WorkerThread'
      const argv = (options.argv ?? []).map(String)
      const env = Object.fromEntries(Object.entries(options.env ?? process.env).map(([key, value]) => [key, String(value)]))
      const data = packWorkerData([options.workerData, environment], options.transferList, this.#shared)
      const start = request('worker', ['start', {
        entry, evaluate: !!options.eval, name: this.#name, env, argv, data, pid: process.pid, stdin: !!options.stdin,
      }], data.buffers)
      this.#id = start.id
      this.#stdio = workerStdio(request, this.#id, options)
      this.#reference.start()
      this.#listen(start.promise).catch(uncaught)
    }

    get threadId() { return this.#id }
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
          const { event, data, memory, buffers } = await request('worker', ['read', this.#id]).promise
          if (event === 'exit') {
            this.#shared.accept(memory)
            status = data
            break
          }
          try {
            if (event === 'online') this.emit('online')
            else if (event === 'stdout' || event === 'stderr') this.#stdio.accept(event, buffers)
            else if (event === 'message') this.emit('message', unpackWorkerData(data, this.#shared, buffers))
            else if (event === 'error') this.emit('error', typeof data === 'string' ? new Error(data) : unpackWorkerData(data, undefined, buffers))
          } catch (error) {
            uncaught(error)
          }
        }
      } catch (error) {
        this.emit('error', error)
      } finally {
        this.#stdio.close()
        this.#shared.close()
        this.#reference.stop()
        this.#id = -1
        this.#done.resolve(status)
        this.emit('exit', status)
      }
    }

    postMessage(value, transfer) {
      if (this.#id < 0) return
      const data = packWorkerData(value, transfer, this.#shared)
      request('worker', ['post', this.#id, data], data.buffers).promise.then(
        updates => this.#shared.accept(updates),
        error => this.emit('messageerror', error),
      )
    }
    ref() { this.#reference.ref() }
    unref() { this.#reference.unref() }
    async terminate() {
      if (this.#id < 0) return
      await request('worker', ['terminate', this.#id]).promise
      return this.#done.promise
    }
    async [Symbol.asyncDispose]() {
      await this.terminate()
    }
  }
}

// 父端口复用本地消息队列和引用计数，宿主端口只承载序列化的数据。
function parentChannel(request, shared) {
  const { port1, port2 } = new MessageChannel()
  // 父端口绑定宿主读取循环，不能仅迁移会话内队列并留下失效的发送函数。
  portTransfers.set(port1, () => {
    throw new DOMException('Cannot transfer object of unsupported type.', 'DataCloneError')
  })
  let pending
  port1.postMessage = (value, transfer) => {
    const data = packWorkerData(value, transfer, shared)
    request('worker', ['send', data], data.buffers).promise.then(updates => shared.accept(updates)).catch(uncaught)
    return true
  }
  function receive() {
    pending = request('worker', ['receive'])
    pending.promise.then(data => {
      if (port2.postMessage(unpackWorkerData(data, shared))) receive()
    }).catch(uncaught)
  }
  port1.once('close', () => pending.cancel())
  receive()
  return port1
}

const upstream = new SharedLink()

export async function workerThreads(request, system) {
  const worker = system.worker
  const [workerData, environment] = worker
    ? unpackWorkerData(await request('worker', ['startup']).promise, upstream)
    : [null, new Map()]
  if (worker) {
    installWorkerStdio(request, worker.stdin)
    process.argv = [process.execPath, worker.evaluate ? '[worker eval]' : worker.entry, ...worker.argv]
    process.env = Object.assign(Object.create(null), worker.env)
  }
  return {
    isInternalThread: false, isMainThread: !worker,
    threadId: worker?.threadId ?? 0, threadName: worker?.name ?? '',
    parentPort: worker ? parentChannel(request, upstream) : null, workerData,
    resourceLimits: {}, BroadcastChannel, MessageChannel, MessagePort, receiveMessageOnPort,
    isMarkedAsUntransferable, markAsUncloneable, markAsUntransferable,
    Worker: workerClass(request, system.workerThreads, environment),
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
    else await loader.require('node:module').runMain(worker.entry)
    await waitForIdle(request)
    const final = packWorkerData(null, [], upstream)
    if (final.memory) await request('worker', ['flush', final]).promise
    return process.exitCode ?? 0
  }
  try {
    return await Promise.race([run(), failure.promise])
  } catch (error) {
    const failure = packWorkerData(error)
    await request('worker', ['failure', failure], failure.buffers).promise
    return 1
  }
}
