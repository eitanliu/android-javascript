import path from 'path-browserify'
import { sessionBuiltin } from './bindings'
import { Readable, Writable } from '@jspm/core/nodelibs/stream'
import { Console } from './console'
import { hasExited, uncaught } from './session-process'
import { waitForIdle } from './worker-threads'
import { configureArguments, environmentWarnings, isWarningOption } from './startup-options'
import { pendingStandardOutput, standardStream } from './standard-output'
import { scriptIpc } from './script-ipc'
import { initializeClusterWorker } from './cluster'

// 独立会话只接收宿主重新核准的参数和环境。直接执行脚本，不经 shell 拼接或展开参数。
export async function startCommand(request, loader, host) {
  delete globalThis.startCommand
  // 独立命令从无主模块的状态启动。预加载脚本、-e 和 ESM 都不应看到直接求值会话的占位属性。
  delete process.mainModule
  const { args, env, cwd, ipc, serialization, clusterId } = await host.command()
  const bytes = Buffer
  const stdin = new Readable({
    read() {
      // data 监听器可能同步退出脚本。沿用会话的未捕获异常分派，不留下无人处理的 Promise。
      host.stdin().then(
        data => this.push(data == null ? null : bytes.from(data, 'base64')),
        error => this.destroy(error),
      ).catch(uncaught)
    },
  })
  const pipe = send => new Writable({
    write(chunk, encoding, done) {
      send(chunk.toString('base64')).then(() => done(), done)
    },
  })
  const stdout = pipe(host.stdout)
  const stderr = pipe(host.stderr)
  const streams = {
    stdin: standardStream(0, stdin),
    stdout: standardStream(1, stdout, true),
    stderr: standardStream(2, stderr, true),
  }
  for (const [key, value] of Object.entries(streams)) {
    Object.defineProperty(process, key, { value, configurable: true, enumerable: true })
  }
  Object.assign(console, new Console(stdout, stderr))
  process.env = Object.assign(Object.create(null), env)
  const directory = path.resolve('/', cwd)
  request.commandDirectory(directory)
  const failure = Promise.withResolvers()
  uncaught.onFatal = failure.reject
  let channel
  if (ipc) {
    channel = scriptIpc(process, {
      child: true, serialization,
      async send(frame) {
        if (request.volume && request.beforeFile) await request.beforeFile()
        if (request.flushMemory) await request.flushMemory()
        return host.ipcSend(frame)
      },
      receive() {
        const task = request('call', ['ipcReceive', []])
        task.unref()
        return task.promise
      },
    })
    if (Number.isInteger(clusterId) && clusterId > 0) initializeClusterWorker(process, clusterId)
    channel.pump().catch(failure.reject)
  }
  // 显式退出只等已提交的 IPC 消息和已报告字节数的同步写入，不等异步尾部任务或对端消息。
  const exit = request.exit
  let closing
  request.exit = (code, signal, trace) => {
    if (signal) return exit(code, signal, trace)
    const pending = [pendingStandardOutput(stdout), pendingStandardOutput(stderr), channel?.flush()].filter(Boolean)
    if (!pending.length) return exit(code, signal, trace)
    closing = Promise.allSettled(pending).then(() => exit(code, signal, trace))
  }

  async function run() {
    let warningOptions
    try {
      warningOptions = environmentWarnings(process.env.NODE_OPTIONS)
    } catch (error) {
      console.error(error.message)
      return 9
    }
    const imports = []
    let index = 0
    let source
    while (index < args.length && args[index].startsWith('-')) {
      const flag = args[index++]
      if (flag === '--') break
      if (flag === '--test-update-snapshots') continue
      if (isWarningOption(flag)) continue
      if (flag === '-e' || flag === '--eval') {
        source = args[index++]
        if (source === undefined) throw Error(flag + ' requires an argument')
        break
      }
      if (flag === '--import') {
        if (index >= args.length) throw Error('--import requires a specifier')
        imports.push(args[index++])
      } else if (flag.startsWith('--import=')) imports.push(flag.slice(9))
      else if (!['--conditions=node', '--input-type=module', '--input-type=commonjs', '--experimental-strip-types'].includes(flag) &&
          !/^--max-heap-size=\d+$/.test(flag)) {
        console.error('Unsupported script option: ' + flag)
        return 9
      }
    }
    configureArguments(process, args.slice(0, index), warningOptions)
    const argv = args.slice(index)
    if (source === undefined) {
      if (!argv.length) throw Error('Missing script entry')
      argv[0] = path.resolve(directory, argv[0])
    }
    process.argv = [process.execPath, ...argv]
    for (const specifier of imports) await loader.preload(specifier)
    if (source !== undefined) await globalThis.evaluateScript(source, true)
    else await sessionBuiltin('node:module').runMain(argv[0])
    await waitForIdle(request)
    return process.exitCode ?? 0
  }

  try {
    return await Promise.race([run(), failure.promise])
  } catch (error) {
    if (hasExited()) return process.exitCode ?? 0
    console.error(error?.stack || String(error))
    return 1
  } finally {
    if (hasExited()) await closing
    else {
      if (request.flushMemory) await request.flushMemory()
      await channel?.flush()
      await Promise.all([stdout, stderr].map(stream => new Promise(resolve => stream.end(resolve))))
    }
  }
}
