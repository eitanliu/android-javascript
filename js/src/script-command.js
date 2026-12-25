import path from 'path-browserify'
import { Readable, Writable } from '@jspm/core/nodelibs/stream'
import { Console } from './console'
import { uncaught } from './session-process'
import { waitForIdle } from './worker-threads'

// 独立会话只接收宿主重新核准的参数和环境。直接执行脚本，不经 shell 拼接或展开参数。
export async function startCommand(request, loader, host) {
  delete globalThis.startCommand
  const { args, env, cwd } = await host.command()
  const bytes = Buffer
  const stdin = new Readable({
    read() {
      host.stdin().then(data => this.push(data == null ? null : bytes.from(data, 'base64')), error => this.destroy(error))
    },
  })
  const pipe = send => new Writable({
    write(chunk, encoding, done) {
      send(chunk.toString('base64')).then(() => done(), done)
    },
  })
  const stdout = pipe(host.stdout)
  const stderr = pipe(host.stderr)
  for (const [key, value] of Object.entries({ stdin, stdout, stderr })) {
    Object.defineProperty(process, key, { value, configurable: true, enumerable: true })
  }
  Object.assign(console, new Console(stdout, stderr))
  process.env = Object.assign(Object.create(null), env)
  const directory = path.resolve('/', cwd)
  process.cwd = () => directory
  const failure = Promise.withResolvers()
  uncaught.onFatal = failure.reject

  async function run() {
    const imports = []
    let index = 0
    let source
    while (index < args.length && args[index].startsWith('-')) {
      const flag = args[index++]
      if (flag === '--') break
      if (flag === '--test-update-snapshots') continue
      if (flag === '--no-warnings') {
        Object.defineProperty(process, 'noProcessWarnings', { value: true, enumerable: true, configurable: true })
        continue
      }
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
    process.execArgv = args.slice(0, index)
    const argv = args.slice(index)
    if (source === undefined) {
      if (!argv.length) throw Error('Missing script entry')
      argv[0] = path.resolve(directory, argv[0])
    }
    process.argv = [process.execPath, ...argv]
    for (const specifier of imports) await loader.preload(specifier)
    if (source !== undefined) await globalThis.evaluateScript(source, true)
    else await loader.require('node:module').runMain(argv[0])
    await waitForIdle(request)
    return process.exitCode ?? 0
  }

  try {
    return await Promise.race([run(), failure.promise])
  } catch (error) {
    console.error(error?.stack || String(error))
    return 1
  } finally {
    await Promise.all([stdout, stderr].map(stream => new Promise(resolve => stream.end(resolve))))
  }
}
