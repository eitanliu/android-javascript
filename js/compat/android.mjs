import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { localStorageStages } from './local-storage-cases.mjs'
import { fixedPriorityCase } from './process-modes.mjs'
import {
  eventFlags, eventSourceFlag, statuses, streamIteratorEnabled, testModuleMocksFlag, unavailable, validateCases,
  vmModulesFlag, webStorageFlag,
} from './protocol.mjs'

const application = 'com.eitanliu.javascript.test'
const component = application + '/androidx.test.runner.AndroidJUnitRunner'
const method = 'com.eitanliu.javascript.NodeCompatibilityTest#executeSuite'

// 结果与测试日志分开传输。探测全局对象时不能提前实例化 process 的惰性标准流。
export function deviceSource(test) {
  const filename = JSON.stringify(test.filename)
  // 内存卷和宿主目录互斥。附件直接写入当前会话的卷，避免额外授予磁盘访问权限。
  const memory = test.mode === 'memory' && test.fixtures?.length ? `
    for (const file of ${JSON.stringify(test.fixtures)}) {
      const fs = require('node:fs')
      const parent = require('node:path').posix.dirname(file.path)
      if (parent !== '.') fs.mkdirSync(parent, { recursive: true })
      fs.writeFileSync(file.path, Buffer.from(file.base64, 'base64'))
    }
  ` : ''
  const setup = test.id.startsWith('reflect/') ? '' : `
    Object.assign(process.env, ${JSON.stringify(test.env ?? {})})
    process.execArgv.push(...${JSON.stringify(eventFlags(test))})
    process.argv = [process.execPath, ${filename}, ...${JSON.stringify(test.args ?? [])}]
    // 与原生 --no-warnings 对齐。warning 事件继续交给测试监听器，普通 stderr 仍完整采集。
    process.on('warning', () => {})
    function capture(key) {
      return (data, encoding, callback) => {
        const bytes = typeof data === 'string' ? Buffer.from(data, typeof encoding === 'string' ? encoding : 'utf8') : Buffer.from(data)
        logs[key].push(bytes)
        const done = typeof encoding === 'function' ? encoding : callback
        if (done) process.nextTick(done)
        return true
      }
    }
    process.stdout.write = capture('stdout')
    process.stderr.write = capture('stderr')
  `
  return `
    const logs = { stdout: [], stderr: [] }
    const Bytes = Buffer
    const nextTurn = setImmediate
    ${setup}
    const record = {}
    try {
      ${memory}
      const result = await (async function (__filename, __dirname) {
        ${test.source}
      })(${filename}, ${JSON.stringify(posix.dirname(test.filename))})
      if (process.getActiveResourcesInfo().includes('Test')) {
        do {
          await new Promise(resolve => nextTurn(resolve))
        } while (process.getActiveResourcesInfo().includes('Test'))
        await new Promise(resolve => nextTurn(resolve))
      }
      record.returnType = result === null ? 'null' : typeof result
      record.value = Object.is(result, -0) ? '-0' : typeof result === 'object' ? JSON.stringify(result) : String(result)
      record.exitCode = process.exitCode ?? 0
      record.status = record.exitCode === ${test.expectedExit ?? 0} ? 'pass' : 'fail'
    } catch (failure) {
      const { name = 'Error', code, message = String(failure), stack } = failure ?? {}
      record.error = { name, code, message, stack }
      record.status = code === 'ERR_TEST_SKIP' ? 'skip' : 'fail'
      record.exitCode = 0
    }
    record.stdout = Bytes.concat(logs.stdout).toString()
    record.stderr = Bytes.concat(logs.stderr).toString()
    return JSON.stringify(record)
  `
}

// 不使用 execFile 的默认输出上限，保留整份原型和二进制差异。序列号必须显式提供。
function invoke(serial, args, input, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const child = spawn('adb', ['-s', serial, ...args], { stdio: 'pipe', timeout })
    const out = []
    const err = []
    child.stdout.on('data', chunk => out.push(chunk))
    child.stderr.on('data', chunk => err.push(chunk))
    child.on('error', reject)
    child.on('close', (status, signal) => {
      if (status === 0) resolve(Buffer.concat(out).toString())
      else {
        const error = Error(Buffer.concat(err).toString().trim() || 'adb exited ' + (signal ?? status))
        Object.defineProperty(error, 'stdout', { value: Buffer.concat(out).toString() })
        reject(error)
      }
    })
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') reject(error)
    })
    child.stdin.end(input)
  })
}

// 每批使用独立的系统沙箱连接，单条用例仍有自己的 isolate 和原定超时。
// 保留已结束和中途退出的记录，切换连接时只交付尚未开始的用例。
export async function runAndroidBatches(tests, execute) {
  validateCases(tests)
  const results = []
  let metadata
  let activeId = null
  let transportError
  try {
    while (results.length < tests.length) {
      const pending = tests.slice(results.length, results.length + 128)
      const { status, output = '', failure } = await execute(pending)
      transportError = failure
      const [header, ...lines] = output.split('\n')
      if (!header || !lines.length) throw Error('No Android runtime metadata: ' + status)
      const engine = JSON.parse(header)
      if (!engine || engine.platform !== 'android') throw Error('Invalid Android runtime metadata')
      if (metadata && !isDeepStrictEqual(engine, metadata)) throw Error('Android runtime changed between batches')
      metadata = engine
      let index = 0
      // 设备端逐条写入换行符并 flush。末尾半行不参与状态推断。
      const tail = lines.pop()
      for (const line of lines) {
        const row = JSON.parse(line)
        const started = row.started === true
        if (!pending[index] || row.id !== pending[index].id || (started ? activeId !== null : activeId !== row.id)) {
          throw Error('Out-of-order Android result: ' + row.id)
        }
        if (started) activeId = row.id
        else {
          if (!statuses.has(row.status)) throw Error('Invalid Android result: ' + row.id)
          results.push({ ...engine, ...row })
          index++
          activeId = null
        }
      }
      if (failure) throw failure
      if (tail) throw Error('Truncated Android result')
      if (activeId && /\bProcess (?:exited|crashed|died)\b/i.test(status)) {
        results.push(unavailable(pending[index], engine, 'crash', status.trim()))
        activeId = null
        continue
      }
      const broken = ['timeout', 'crash', 'error'].includes(results.at(-1)?.status)
      if (activeId || !/^\s*OK \(1 test\)\s*$/m.test(status) || !index || (index !== pending.length && !broken)) {
        throw Error('Incomplete instrumentation: ' + status)
      }
    }
  } catch (error) {
    // 未收到开始记录不代表一定没有执行，传输故障时不能自动重发。
    const cause = transportError ?? error
    const rest = results.length + (activeId === null ? 0 : 1)
    throw Object.assign(Error(cause?.message ?? String(cause), { cause }), {
      metadata: metadata ?? null, results, activeId, unconfirmedIds: tests.slice(rest).map(test => test.id),
    })
  }
  return { metadata, results }
}

export class AndroidAdapter {
  #adb
  name = 'android'
  metadata = { platform: 'android' }

  constructor(serial, adb = invoke) {
    if (!serial?.trim()) throw Error('Specify an Android device serial')
    this.serial = serial
    this.#adb = adb
  }

  async initialize() {
    const state = await this.#adb(this.serial, ['get-state'])
    if (state.trim() !== 'device') throw Error('Android device unavailable')
    await this.#adb(this.serial, ['exec-out', 'run-as', application, 'pwd'])
  }

  async execute(test) {
    return (await this.executeBatch([test]))[0]
  }

  async executeBatch(tests) {
    const { metadata, results } = await runAndroidBatches(tests, async pending => {
      const ticket = randomUUID()
      const path = 'cache/node-compat-' + ticket
      const input = pending.map(test => {
        const fixed = fixedPriorityCase(test)
        if (fixed) return JSON.stringify({ id: fixed.id, mode: fixed.mode })
        const stages = localStorageStages(test)
        return JSON.stringify({
          id: test.id, source: stages ? undefined : deviceSource(test), timeoutMs: test.timeoutMs ?? 15000,
          stages: stages?.map(deviceSource),
          mode: test.mode ?? 'default', npm: !!test.npm, expectedExit: test.expectedExit,
          experimentalStreamIter: streamIteratorEnabled(test) || undefined,
          experimentalVmModules: test.flags?.includes(vmModulesFlag) || undefined,
          experimentalTestModuleMocks: test.flags?.includes(testModuleMocksFlag) || undefined,
          experimentalEventSource: test.flags?.includes(eventSourceFlag) || undefined,
          experimentalWebStorage: test.flags?.includes(webStorageFlag) || undefined,
          fixtures: test.mode === 'memory' ? undefined : test.fixtures,
        })
      }).join('\n') + '\n'
      const shell = (command, data) => this.#adb(this.serial, ['shell', '-T', "run-as " + application + " sh -c '" + command + "'"], data)
      const batch = {}
      async function attempt(action) {
        try {
          return await action()
        } catch (failure) {
          batch.failure ??= failure
          return failure.stdout
        }
      }
      try {
        await attempt(() => shell('cat > ' + path, input))
        if (batch.failure) return batch
        batch.status = await attempt(() => this.#adb(this.serial, [
          'shell', 'am', 'instrument', '-w', '-e', 'class', method, '-e', 'nodeCompatibility', ticket, component,
        ], undefined, 60000 + pending.reduce((sum, test) => sum + (test.timeoutMs ?? 15000), 0)))
        // 即使仪器命令超时或异常退出，也尽量在清理前取回已经落盘的完整记录。
        batch.output = await attempt(() => shell('cat ' + path + '.out'))
      } finally {
        await attempt(() => shell('rm -f ' + path + ' ' + path + '.out'))
      }
      return batch
    })
    if (metadata) this.metadata = metadata
    return results
  }

  async reset() {}
  async dispose() {}
}
