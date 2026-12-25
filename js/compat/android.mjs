import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { unavailable, validateCases } from './protocol.mjs'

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
    Object.assign(console, new (require('node:console').Console)(process.stdout, process.stderr))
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
      else reject(Error(Buffer.concat(err).toString().trim() || 'adb exited ' + (signal ?? status)))
    })
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') reject(error)
    })
    child.stdin.end(input)
  })
}

export class AndroidAdapter {
  name = 'android'
  metadata = { platform: 'android' }

  constructor(serial) {
    if (!serial?.trim()) throw Error('Specify an Android device serial')
    this.serial = serial
  }

  async initialize() {
    const state = await invoke(this.serial, ['get-state'])
    if (state.trim() !== 'device') throw Error('Android device unavailable')
    await invoke(this.serial, ['exec-out', 'run-as', application, 'pwd'])
  }

  async execute(test) {
    return (await this.executeBatch([test]))[0]
  }

  async executeBatch(tests) {
    validateCases(tests)
    const results = []
    while (results.length < tests.length) {
      const pending = tests.slice(results.length)
      const ticket = randomUUID()
      const path = 'cache/node-compat-' + ticket
      const input = pending.map(test => JSON.stringify({
        id: test.id, source: deviceSource(test), timeoutMs: test.timeoutMs ?? 15000,
        mode: test.mode ?? 'default', npm: !!test.npm, expectedExit: test.expectedExit,
        fixtures: test.mode === 'memory' ? undefined : test.fixtures,
      })).join('\n') + '\n'
      const shell = (command, data) => invoke(this.serial, ['shell', '-T', "run-as " + application + " sh -c '" + command + "'"], data)
      try {
        await shell('cat > ' + path, input)
        const status = await invoke(this.serial, [
          'shell', 'am', 'instrument', '-w', '-e', 'class', method, '-e', 'nodeCompatibility', ticket, component,
        ], undefined, 60000 + pending.reduce((sum, test) => sum + (test.timeoutMs ?? 15000), 0))
        const output = await shell('cat ' + path + '.out')
        const [header, ...lines] = output.trimEnd().split('\n')
        if (!header) throw Error('No Android runtime metadata: ' + status)
        this.metadata = JSON.parse(header)
        let current
        for (const line of lines) {
          const row = JSON.parse(line)
          if (row.id !== tests[results.length]?.id) throw Error('Out-of-order Android result: ' + row.id)
          if (row.started) {
            current = row.id
            continue
          }
          results.push({ ...this.metadata, ...row })
          current = undefined
        }
        if (current) {
          results.push(unavailable(tests[results.length], this.metadata, 'crash', status.trim()))
        } else if (!/OK \(1 test\)/.test(status) || results.length !== tests.length) {
          throw Error('Incomplete instrumentation: ' + status)
        }
      } finally {
        await shell('rm -f ' + path + ' ' + path + '.out')
      }
    }
    return results
  }

  async reset() {}
  async dispose() {}
}
