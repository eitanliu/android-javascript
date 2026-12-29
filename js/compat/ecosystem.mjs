import { readFile } from 'node:fs/promises'

// 沿用项目与仪器测试共同锁定的 npm 资源。导入、基础调用和场景各在独立实例中执行。
const packages = {
  ms: {
    load: "const ms = require('ms')",
    binding: 'ms',
    basic: "return JSON.stringify([ms('1.5h'), ms('invalid') === undefined, ms(7200000, { long: true })])",
    scenario: `
      const deadlines = ['30s', '2m', '1.5h'].map(value => ms(value))
      const start = Date.parse('2024-02-29T23:59:30Z')
      return JSON.stringify(deadlines.map(delay => new Date(start + delay).toISOString()))
    `,
  },
  semver: {
    load: "const semver = require('semver')",
    binding: 'semver.satisfies',
    basic: "return JSON.stringify([semver.clean(' v1.2.3 '), semver.satisfies('2.1.0', '^2.0.0'), semver.valid('1.0')])",
    scenario: `
      const candidates = ['2.0.0', '1.10.0', '1.12.0-beta.2', '1.9.1']
      const range = new semver.Range('>=1.8.0 <2')
      return JSON.stringify([semver.maxSatisfying(candidates, range), candidates.filter(v => range.test(v)).sort(semver.compare)])
    `,
  },
  dayjs: {
    load: "const dayjs = require('dayjs')",
    binding: 'dayjs',
    basic: "return JSON.stringify([dayjs(0).toISOString(), dayjs('invalid').isValid()])",
    scenario: `
      dayjs.extend((await import('dayjs/plugin/utc.js')).default)
      const invoice = dayjs.utc('2024-01-31T14:59:00Z')
      const due = invoice.add(1, 'month').add(1, 'minute')
      return JSON.stringify([invoice.format('YYYY-MM-DD'), due.format('YYYY-MM-DD HH:mm'), due.diff(invoice, 'minute')])
    `,
  },
  'lodash-es': {
    load: "const lodash = await import('lodash-es')",
    binding: 'lodash.groupBy',
    basic: "return JSON.stringify([lodash.add(19, 23), lodash.uniq([0, 3, 3, 0, 1])])",
    scenario: `
      const rows = [{ sku: 'b', count: 2 }, { sku: 'a', count: 5 }, { sku: 'b', count: 7 }]
      const groups = lodash.groupBy(rows, 'sku')
      return JSON.stringify(Object.keys(groups).sort().map(key => [key, lodash.sumBy(groups[key], 'count')]))
    `,
  },
}

function caseOf(category, name, source, apis = [], options = {}) {
  const id = category + '/' + name
  return {
    id, filename: id + '.cjs', source, category, apis,
    modules: [...new Set(apis.map(api => api.split('.')[0]).filter(id => id.startsWith('node:')))],
    ...options,
  }
}

function packageCases(lock) {
  const tests = []
  for (const [name, spec] of Object.entries(packages)) {
    const version = lock.packages['node_modules/' + name].version
    const load = `
      ${spec.load}
      const version = require('${name}/package.json').version
      if (version !== '${version}' || typeof ${spec.binding} !== 'function') throw Error('Unexpected ${name} package')
    `
    for (const level of ['import', 'basic', 'scenario']) {
      const source = load + (level === 'import' ? 'return version' : spec[level])
      tests.push(caseOf('npm', name + '@' + version + '/' + level, source, [], {
        modules: ['node:module'], npm: true, packageName: name, packageVersion: version, level,
      }))
    }
  }
  return tests
}

const binaryFixture = { path: 'input/样本.bin', base64: Buffer.from([0, 128, 255, 10]).toString('base64') }
const componentFields = ['ares', 'modules', 'openssl', 'uv', 'v8', 'zlib']
const componentVersions = Object.fromEntries(componentFields.map(key => ['node:process.versions.' + key, 'value']))

// 比较移除迭代监听器的实际时点。只允许中间的流动状态不同，缓冲数据、错误、最终状态必须相同。
async function iteratorHandoff(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const { duplexPair } = require('node:stream')
  const http2 = require('node:http2')
  const records = {}
  for (const scenario of ['complete', 'closed', 'preserve', 'destroy', 'buffered']) {
    const [left, right] = duplexPair()
    const server = http2.performServerHandshake(left)
    const client = http2.connect('http://iteration.test', { createConnection: () => right })
    try {
      const ready = once(server, 'stream')
      const input = client.request({ ':method': 'POST', ':path': '/body' })
      const [reply] = await ready
      const headers = once(input, 'response')
      reply.respond({ ':status': 200 })
      await headers
      input.setEncoding('utf8')
      reply.resume()
      input.end()
      const keep = scenario === 'preserve' || scenario === 'buffered'
      const iterator = keep ? input.iterator({ destroyOnReturn: false }) : input.iterator()
      if (scenario === 'closed') {
        const closed = once(reply, 'close')
        reply.end('data')
        await closed
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(input.closed, true)
        assert.equal(input.readableLength, 4)
      } else reply.write('data')
      assert.deepEqual(await iterator.next(), { value: 'data', done: false })
      assert.equal(input.readableFlowing, false)
      if (scenario === 'buffered') {
        const readable = once(input, 'readable')
        reply.write('cached')
        await readable
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(input.readableLength, 6)
        await iterator.return()
        const [block] = await once(input, 'data')
        assert.equal(block, 'cached')
        reply.end()
        continue
      }
      if (scenario === 'complete') {
        reply.end()
        assert.equal((await iterator.next()).done, true)
      } else if (scenario === 'closed') {
        await assert.rejects(iterator.next(), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
      } else {
        assert.equal((await iterator.return()).done, true)
        assert.equal(input.destroyed, !keep)
      }
      const states = [input.readableFlowing]
      await Promise.resolve()
      states.push(input.readableFlowing)
      assert.ok(states.every(value => value === false || value === null))
      await new Promise(resolve => process.nextTick(resolve))
      const settled = scenario === 'destroy' ? false : null
      assert.equal(input.readableFlowing, settled)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(input.readableFlowing, settled)
      if (keep) {
        input.resume()
        reply.end()
      }
      records[scenario] = states
    } finally {
      client.destroy()
      server.destroy()
      left.destroy()
      right.destroy()
    }
  }
  return records
}

/** 各例只使用该测试新建的目录、合成数据和脚本。系统信息用例与普通行为用例分开统计。 */
export async function ecosystemCases() {
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'))
  return [
    ...packageCases(lock),
    caseOf('platform', 'iterator-listener-state', 'return await (' + iteratorHandoff + ')(require)', [
      'node:stream.Readable.prototype.iterator', 'node:stream.Readable.prototype.readableFlowing',
      'node:process.nextTick', 'node:http2.performServerHandshake',
    ], {
      platformReason: '系统端用 Promise 微任务调度 nextTick，异步迭代结束后 readableFlowing 的瞬时值可能先变为 null',
    }),
    caseOf('platform', 'os-identity', `
      const os = require('node:os')
      return JSON.stringify([os.platform(), os.type(), os.arch(), os.endianness()])
    `, ['node:os.platform', 'node:os.type', 'node:os.arch', 'node:os.endianness'], {
      platformReason: '操作系统和进程架构按所在平台报告，桌面与 Android 取值不同',
    }),
    caseOf('platform', 'os-resource-visibility', `
      const os = require('node:os')
      return JSON.stringify([os.cpus().length > 0, os.totalmem() > 0, os.freemem() > 0, os.availableParallelism() >= 1])
    `, ['node:os.cpus', 'node:os.totalmem', 'node:os.freemem', 'node:os.availableParallelism'], {
      platformReason: '独立会话默认不披露宿主 CPU 清单或系统内存计数',
    }),
    caseOf('platform', 'engine-start-timing', `
      const assert = require('node:assert/strict')
      const entry = require('node:perf_hooks').performance.nodeTiming
      const { nodeStart, v8Start, bootstrapComplete } = entry
      assert.ok(nodeStart === -1 || nodeStart >= 0 && nodeStart <= bootstrapComplete)
      assert.ok(v8Start === -1 || v8Start >= 0 && v8Start <= bootstrapComplete)
      assert.equal(entry.toJSON().nodeStart, nodeStart)
      assert.equal(entry.toJSON().v8Start, v8Start)
      return { nodeStart: nodeStart >= 0, v8Start: v8Start >= 0 }
    `, ['node:perf_hooks.PerformanceNodeTiming.prototype.nodeStart', 'node:perf_hooks.PerformanceNodeTiming.prototype.v8Start'], {
      sourceVerificationTypes: {
        'node:perf_hooks.PerformanceNodeTiming.prototype.nodeStart': 'value',
        'node:perf_hooks.PerformanceNodeTiming.prototype.v8Start': 'value',
      },
      platformReason: 'Android 没有独立的 Node 主进程，系统接口未提供 V8 启动时刻。两项返回未观测值 -1',
    }),
    caseOf('platform', 'process-release', `
      const versions = {}
      for (const name of ${JSON.stringify(componentFields)}) {
        const version = process.versions[name]
        if (version !== undefined) require('node:assert/strict').equal(typeof version, 'string')
        versions[name] = version ?? null
      }
      return JSON.stringify([process.release.name, process.version, process.versions.node ?? null, versions])
    `, ['node:process.release', 'node:process.version', 'node:process.versions', ...Object.keys(componentVersions)], {
      sourceVerificationTypes: componentVersions,
      platformReason: '默认保留系统引擎身份。Node 编译依赖和原生扩展 ABI 不代表 Android 会话的组件版本',
    }),
    caseOf('platform', 'repl-history-tail', `
      const fs = require('node:fs/promises')
      const { PassThrough } = require('node:stream')
      const { once } = require('node:events')
      const input = new PassThrough()
      const session = require('node:repl').start({
        input, output: new PassThrough(), terminal: false,
        eval(code, context, filename, callback) { callback() },
      })
      const file = 'rewrite.history'
      try {
        await fs.writeFile(file, 'longer record\\nobsolete')
        await new Promise((resolve, reject) => {
          session.setupHistory(file, error => error ? reject(error) : resolve())
        })
        session.history = ['短']
        const flushed = once(session, 'flushHistory')
        input.write('line\\n')
        await flushed
        const text = await fs.readFile(file, 'utf8')
        if (!text.startsWith('短')) throw new Error('Missing history update')
        return { bytes: Buffer.byteLength(text), complete: text === '短' }
      } finally {
        session.close()
      }
    `, ['node:repl.REPLServer.prototype.setupHistory'], {
      mode: 'files',
      platformReason: 'Node.js 24.24.0 较短的历史覆盖可能保留旧尾部。当前会话按最新内容的字节数截短，避免留下已删除记录',
    }),
    caseOf('platform', 'vm-port-realm', `
      const { MessageChannel, moveMessagePortToContext } = require('node:worker_threads')
      const vm = require('node:vm')
      const context = vm.createContext({})
      const { port1, port2 } = new MessageChannel()
      const moved = moveMessagePortToContext(port1, context)
      try {
        context.port = moved
        const local = vm.runInContext('port instanceof Object && port.postMessage instanceof Function', context)
        if (!local) throw new Error('Missing target context port')
        return [moved instanceof Object, moved.postMessage instanceof Function]
      } finally {
        moved.close()
        port2.close()
      }
    `, ['node:worker_threads.moveMessagePortToContext', 'node:vm.createContext', 'node:vm.runInContext'], {
      platformReason: '原生调用方可直接持有目标上下文对象，独立系统实例只能返回父会话的端口句柄',
    }),
    caseOf('platform', 'process-inputs', `
      const value = process.env.COMPAT_LABEL
      delete process.env.COMPAT_LABEL
      return JSON.stringify([process.argv.slice(2), value, 'COMPAT_LABEL' in process.env])
    `, ['node:process.argv', 'node:process.env'], {
      args: ['a b', '中文'], env: { COMPAT_LABEL: '示例' },
    }),
    caseOf('platform', 'process-exit', 'process.exit(7)', ['node:process.exit'], { expectedExit: 7 }),
    caseOf('platform', 'denied-child', `
      const child = require('node:child_process')
      const denied = []
      for (const launch of [child.spawn, child.execFile, child.spawnSync, child.execFileSync]) {
        try {
          launch('node-compat-missing-command')
          throw Error('Unexpected process launch')
        } catch (error) {
          if (error.code !== 'ERR_ACCESS_DENIED') throw error
          denied.push([error.code, error.permission, error.resource])
        }
      }
      return JSON.stringify(denied)
    `, ['spawn', 'execFile', 'spawnSync', 'execFileSync'].map(name => 'node:child_process.' + name), {
      denyChildren: true,
    }),
    caseOf('integration', 'memory-fixtures', `
      const fs = require('node:fs')
      const source = 'input/样本.bin'
      fs.copyFileSync(source, 'copy.bin')
      fs.appendFileSync('copy.bin', Buffer.from([42]))
      const bytes = await fs.promises.readFile('copy.bin')
      fs.unlinkSync('copy.bin')
      return JSON.stringify([bytes.toString('hex'), fs.statSync(source).size, fs.existsSync('copy.bin')])
    `, ['node:fs.copyFileSync', 'node:fs.appendFileSync', 'node:fs.promises.readFile', 'node:fs.unlinkSync',
      'node:fs.statSync', 'node:fs.existsSync'], {
      mode: 'memory', fixtures: [binaryFixture],
    }),
    caseOf('platform', 'files-rename', `
      const fs = require('node:fs')
      const data = fs.readFileSync('input/样本.bin')
      fs.writeFileSync('out.tmp', data.subarray(1))
      fs.renameSync('out.tmp', 'result.bin')
      const handle = await fs.promises.open('result.bin', 'r')
      const bytes = Buffer.alloc(2)
      try {
        const { bytesRead } = await handle.read(bytes, 0, 2, 1)
        return JSON.stringify([data.toString('hex'), bytesRead, [...bytes], fs.existsSync('out.tmp')])
      } finally {
        await handle.close()
      }
    `, ['node:fs.readFileSync', 'node:fs.writeFileSync', 'node:fs.renameSync', 'node:fs.promises.open',
      'node:fs.existsSync', 'node:buffer.Buffer.alloc'], { mode: 'files', fixtures: [binaryFixture] }),
    caseOf('platform', 'files-watch-close', `
      const fs = require('node:fs')
      const { once } = require('node:events')
      const watcher = fs.watch('input', { encoding: 'buffer' })
      const changed = once(watcher, 'change')
      try {
        await new Promise(resolve => setTimeout(resolve, 50))
        await fs.promises.appendFile('input/样本.bin', Buffer.from([42]))
        const [event, filename] = await changed
        if (!['rename', 'change'].includes(event)) throw Error('Unexpected event: ' + event)
        return JSON.stringify([Buffer.isBuffer(filename), filename.toString(), fs.statSync('input/样本.bin').size])
      } finally {
        const closed = once(watcher, 'close')
        watcher.close()
        await closed
      }
    `, ['node:fs.watch', 'node:events.once', 'node:fs.promises.appendFile', 'node:fs.statSync'], {
      mode: 'files', fixtures: [binaryFixture],
    }),
    caseOf('platform', 'worker-directory', `
      const { Worker } = require('node:worker_threads')
      const { once } = require('node:events')
      const worker = new Worker(
        "const { parentPort } = require('node:worker_threads');" +
        "try { parentPort.postMessage(require('node:fs').readFileSync('input/样本.bin').toString('hex')) }" +
        "catch (error) { parentPort.postMessage(error.code ?? error.message) }", { eval: true })
      try {
        const result = await once(worker, 'message')
        if (result.length !== 1 || !['0080ff0a', 'EACCES'].includes(result[0])) {
          throw Error('Unexpected Worker file result: ' + JSON.stringify(result))
        }
        return JSON.stringify(result)
      } finally {
        await worker.terminate()
      }
    `, ['node:worker_threads.Worker', 'node:worker_threads.Worker.prototype.terminate', 'node:fs.readFileSync'], {
      mode: 'files', fixtures: [binaryFixture],
      platformReason: '独立 Worker 不继承父会话的授权目录，原生 Worker 可读取相同工作目录',
    }),
    caseOf('integration', 'loopback-dispose', `
      const { once } = require('node:events')
      const values = []
      for (const name of ['net', 'http', 'dgram']) {
        const udp = name === 'dgram'
        const api = require('node:' + name)
        const resource = udp ? api.createSocket('udp4') : api.createServer()
        const ready = once(resource, 'listening')
        if (udp) resource.bind(0, '127.0.0.1')
        else resource.listen(0, '127.0.0.1')
        await ready
        const address = resource.address()
        let closes = 0
        resource.on('close', () => closes++)
        await resource[Symbol.asyncDispose]()
        let again
        try {
          await resource[Symbol.asyncDispose]()
        } catch (error) {
          again = error.code
        }
        values.push([name, address.address, address.port > 0, closes, again ?? null])
      }
      return JSON.stringify(values)
    `, ['node:net.Server.prototype[Symbol.asyncDispose]', 'node:http.Server.prototype[Symbol.asyncDispose]',
      'node:dgram.Socket.prototype[Symbol.asyncDispose]', 'node:events.once'], { mode: 'loopback' }),
    caseOf('integration', 'worker-transfer', `
      const { Worker } = require('node:worker_threads')
      const { once } = require('node:events')
      const worker = new Worker(
        "const { parentPort } = require('node:worker_threads');" +
        "parentPort.once('message', bytes => {bytes[0] += 1; parentPort.postMessage(bytes)})", { eval: true })
      try {
        const bytes = Uint8Array.of(41, 255)
        const reply = once(worker, 'message')
        worker.postMessage(bytes, [bytes.buffer])
        const [answer] = await reply
        return JSON.stringify([bytes.byteLength, answer.constructor.name, ...answer])
      } finally {
        await worker.terminate()
      }
    `, ['node:worker_threads.Worker', 'node:worker_threads.Worker.prototype.postMessage',
      'node:worker_threads.Worker.prototype.terminate', 'node:events.once']),
    caseOf('integration', 'stream-pipeline', `
      const { Readable, Transform, Writable } = require('node:stream')
      const { pipeline } = require('node:stream/promises')
      const chunks = []
      const sink = new Writable({
        highWaterMark: 1,
        write(chunk, encoding, done) { chunks.push(chunk); queueMicrotask(done) },
      })
      const upper = new Transform({
        transform(chunk, encoding, done) { done(null, chunk.toString().toUpperCase()) },
      })
      await pipeline(Readable.from(['a', 'b', 'é']), upper, sink)
      return JSON.stringify([Buffer.concat(chunks).toString(), sink.writableFinished])
    `, ['node:stream.Readable.from', 'node:stream.Transform', 'node:stream.Writable', 'node:stream/promises.pipeline',
      'node:buffer.Buffer.concat', 'global.queueMicrotask']),
    caseOf('integration', 'abort-event-and-timer', `
      const { once, EventEmitter } = require('node:events')
      const { setTimeout } = require('node:timers/promises')
      const emitter = new EventEmitter()
      const controller = new AbortController()
      const options = { signal: controller.signal }
      const requests = [once(emitter, 'ready', options), setTimeout(5000, 42, options)]
      controller.abort()
      const rows = await Promise.allSettled(requests)
      return JSON.stringify([emitter.listenerCount('ready'), ...rows.map(r => [r.status, r.reason.name, r.reason.code])])
    `, ['node:events.once', 'node:events.EventEmitter.prototype.listenerCount', 'node:timers/promises.setTimeout',
      'global.AbortController.prototype.abort']),
  ]
}
