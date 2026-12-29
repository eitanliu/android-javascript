import { Readable, Writable } from '@jspm/core/nodelibs/stream'
import { constructorNames } from './properties'
import { loopSnapshot } from './diagnostics'

// 每次只传递当前视图的数据，不分离调用者的缓冲区，也不传递 Buffer 池里的其他内容。
class WritableWorkerStdio extends Writable {
  #send

  constructor(send) {
    super()
    this.#send = send
  }
  _write(chunk, encoding, done) {
    if (!chunk.length) {
      done()
      return
    }
    const block = Uint8Array.from(chunk).buffer
    this.#send([block]).then(() => done(), done)
  }
  _writev(entries, done) {
    this._write(Buffer.concat(entries.map(entry => entry.chunk)), 'buffer', done)
  }
  _final(done) {
    this.#send([]).then(() => done(), done)
  }
}

class ReadableWorkerStdio extends Readable {
  #request
  #reading

  constructor(request) {
    super()
    this.#request = request
  }
  _read() {
    if (!this.#request || this.#reading) return
    const task = this.#request('worker', ['stdinRead'])
    this.#reading = task
    task.promise.then(packet => {
      this.#reading = undefined
      if (!this.destroyed) this.push(packet ? Buffer.from(packet.buffers[0]) : null)
    }, error => this.destroy(error))
  }
  _destroy(error, done) {
    this.#reading?.cancel()
    this.#reading = undefined
    if (!this.#request || this.readableEnded) {
      done(error)
      return
    }
    this.#request('worker', ['stdinClose']).promise.then(() => done(error), done)
  }
}

constructorNames({ ReadableWorkerStdio, WritableWorkerStdio })

// 子线程只在脚本实际读取 stdin 时挂起请求。未启用 stdin 时，首次读取直接得到 EOF。
export function installWorkerStdio(request, enabled) {
  const stdin = new ReadableWorkerStdio(enabled ? request : undefined)
  if (!enabled) stdin.push(null)
  const output = name => new WritableWorkerStdio(blocks => request('worker', [name, loopSnapshot()], blocks).promise)
  const stdout = output('stdout')
  const stderr = output('stderr')
  // 显式退出会立即关闭宿主端口。先让已经进入 Writable 队列的数据发完，不等待标准输入。
  const exit = request.exit
  request.exit = (code, signal, trace) => {
    const pending = [stdout, stderr].filter(stream => !stream.destroyed && stream.writableLength)
    if (signal || !pending.length) return exit(code, signal, trace)
    const flush = stream => new Promise(resolve => stream.end(resolve))
    Promise.allSettled(pending.map(flush)).then(() => exit(code, signal, trace))
  }
  for (const [name, value] of Object.entries({ stdin, stdout, stderr })) {
    Object.defineProperty(process, name, { value, configurable: true, enumerable: true })
  }
  // 控制台可能已由其他内置模块提前访问，沿用同一实例并切换目的流。
  console._stdout = stdout
  console._stderr = stderr
}

// 父端输出使用现有 Worker 事件队列保证与 exit 的先后顺序，用户消息由独立分支处理。
export function workerStdio(request, id, options) {
  const stdout = new ReadableWorkerStdio()
  const stderr = new ReadableWorkerStdio()
  if (!options.stdout) stdout.pipe(process.stdout, { end: false })
  if (!options.stderr) stderr.pipe(process.stderr, { end: false })
  const stdin = options.stdin
    ? new WritableWorkerStdio(blocks => request('worker', ['stdinWrite', id], blocks).promise)
    : null
  const ended = new Set()
  function accept(name, buffers) {
    const stream = name === 'stdout' ? stdout : stderr
    if (stream.destroyed || ended.has(stream)) return
    if (buffers?.length) stream.push(Buffer.from(buffers[0]))
    else {
      ended.add(stream)
      stream.push(null)
    }
  }
  return {
    stdin, stdout, stderr, accept,
    close() {
      accept('stdout')
      accept('stderr')
      if (stdin?.writable) stdin.end()
    },
  }
}
