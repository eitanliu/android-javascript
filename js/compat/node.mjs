import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localStorageFileFlag, localStorageStages } from './local-storage-cases.mjs'
import { fixedPriorityCase } from './process-modes.mjs'
import {
  eventFlags, eventSourceFlag, runtimeVersion, streamIteratorEnabled, streamIteratorFlag, testModuleMocksFlag,
  unavailable, validateCases, vmModulesFlag, webStorageFlag,
} from './protocol.mjs'

const entry = fileURLToPath(new URL('./node-entry.cjs', import.meta.url))
const moduleEntry = fileURLToPath(new URL('./node-entry.mjs', import.meta.url))
const ptyLauncher = fileURLToPath(new URL('./pty-runner.py', import.meta.url))

// 每次使用工程锁定的 Node 版本。不会把宿主凭据或 NODE_OPTIONS 传给子进程。
export class NodeReferenceAdapter {
  name = 'node'
  metadata = { platform: process.platform, arch: process.arch, runtimeVersion: process.version }

  async initialize() {
    if (process.version !== runtimeVersion) throw Error('Expected Node.js ' + runtimeVersion + ', got ' + process.version)
  }

  async execute(test) {
    test = fixedPriorityCase(test) ?? test
    validateCases([test])
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'node-reference-')))
    const cwd = join(folder, 'work')
    try {
      await mkdir(cwd)
      for (const fixture of test.fixtures ?? []) {
        const file = join(cwd, fixture.path)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, Buffer.from(fixture.base64, 'base64'))
      }
      const stages = localStorageStages(test)
      if (!stages) return await this.#run(test, folder, cwd, false)
      const start = performance.now()
      let result
      for (const stage of stages) {
        // 文件只在本用例的专用目录内复用。上一次的结果不得作为提前退出阶段的成功回包。
        await rm(join(folder, 'result.json'), { force: true })
        result = await this.#run(stage, folder, cwd, true)
        result.durationMs = performance.now() - start
        if (result.status !== 'pass' || result.stdout || result.stderr || result.exitCode !== 0 ||
            result.returnType !== 'string' || result.value !== 'ok') {
          const error = result.error ?? { name: 'StorageStageError', message: 'Unexpected Web Storage output' }
          result.error = { ...error, message: 'Web Storage stage ' + stage.args[0] + ': ' + error.message }
          if (result.status === 'pass') result.status = 'fail'
          break
        }
      }
      return result
    } catch (error) {
      return unavailable(test, this.metadata, 'error', error.message)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  }

  async #run(test, folder, cwd, persistent) {
    try {
      const output = join(folder, 'result.json')
      const env = { HOME: folder, TMPDIR: folder, TEMP: folder, TMP: folder, TZ: 'UTC' }
      if (test.coverageDirectory != null) {
        // 参考端的覆盖文件始终留在该用例独占的工作目录内。
        const relative = posix.resolve('/', test.coverageDirectory).slice(1)
        if (/[\\:\0]/.test(relative)) throw Error('Invalid coverage directory')
        env.NODE_V8_COVERAGE = join(cwd, relative)
      }
      const flags = test.denyChildren ? ['--permission', '--allow-fs-read=' + entry, '--allow-fs-write=' + output] : []
      if (test.flags?.includes('--pending-deprecation')) flags.push('--pending-deprecation')
      flags.push(...eventFlags(test))
      if (streamIteratorEnabled(test)) flags.push(streamIteratorFlag)
      if (test.flags?.includes(vmModulesFlag)) flags.push(vmModulesFlag)
      if (test.flags?.includes(testModuleMocksFlag)) flags.push(testModuleMocksFlag)
      if (test.flags?.includes(eventSourceFlag)) flags.push(eventSourceFlag)
      if (test.flags?.includes(webStorageFlag)) flags.push(webStorageFlag)
      if (persistent) flags.push(localStorageFileFlag)
      const start = performance.now()
      const pty = test.mode === 'pty' && [
        'behavior/parity-tty-loopback', 'behavior/parity-tty-cancel',
        'behavior/review-tty-input', 'behavior/review-tty-output',
        'behavior/review-iter-terminal',
        'behavior/returned-terminal',
      ].includes(test.id)
      // 既有基线仍走 CommonJS 文件入口。按需验证无主模块的启动方式，测试源码始终经 stdin 传入。
      const invocation = test.referenceEntry === 'eval' ? ['-e', 'require(' + JSON.stringify(entry) + ')'] :
        [test.referenceEntry === 'module' ? moduleEntry : entry]
      const args = test.referenceWarnings === 'default' ? [...flags, ...invocation] : ['--no-warnings', ...flags, ...invocation]
      const child = spawn(pty ? 'python3' : process.execPath, pty ? ['-I', ptyLauncher, process.execPath, ...args] : args, {
        cwd, env,
        stdio: 'pipe',
      })
      const stdout = []
      const stderr = []
      child.stdout.on('data', data => stdout.push(data))
      child.stderr.on('data', data => stderr.push(data))
      const close = new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('close', (code, signal) => resolve({ code, signal }))
      })
      let expired = false
      const timer = setTimeout(() => {
        expired = child.kill('SIGKILL')
      }, test.timeoutMs ?? 15000)
      let end
      try {
        child.stdin.on('error', error => {
          if (error.code !== 'EPIPE') child.kill()
        })
        child.stdin.end(JSON.stringify(test))
        end = await close
      } finally {
        clearTimeout(timer)
      }
      const clean = text => text?.replaceAll(folder, '<workspace>').replaceAll(dirname(entry), '<runner>')
      const result = {
        ...this.metadata, id: test.id, durationMs: performance.now() - start, exitCode: end.code,
        stdout: Buffer.concat(stdout).toString(), stderr: clean(Buffer.concat(stderr).toString()),
      }
      if (expired || end.signal) {
        return { ...result, status: expired ? 'timeout' : 'crash', error: { name: 'Signal', message: end.signal } }
      }
      const record = await readFile(output, 'utf8').then(JSON.parse, error => {
        if (error.code !== 'ENOENT') throw error
        if (test.expectedExit === end.code) return { status: 'pass' }
        return { status: 'fail', error: { name: 'EarlyExit', message: 'No result before exit ' + end.code } }
      })
      if (record.status === 'pass' && end.code !== (test.expectedExit ?? 0)) {
        record.status = 'fail'
        record.error = { name: 'ExitError', message: 'Unexpected exit ' + end.code }
      }
      if (record.error) {
        record.error.message = clean(record.error.message)
        record.error.stack = clean(record.error.stack)
      }
      if (test.normalize?.includes('cwd')) {
        result.stdout = result.stdout.replaceAll(cwd, '<cwd>')
        record.value = record.value?.replaceAll(cwd, '<cwd>')
      }
      result.stdout = clean(result.stdout)
      record.value = clean(record.value)
      return { ...result, ...record }
    } catch (error) {
      return unavailable(test, this.metadata, 'error', error.message)
    }
  }

  async executeBatch(tests) {
    const rows = Array(tests.length)
    let websocket = Promise.resolve()
    let index = 0
    const next = async () => {
      while (index < tests.length) {
        const i = index++
        // 同一时刻只运行一个 WebSocket 回环用例，其他独立进程仍可并行。
        const test = tests[i]
        if (test.mode === 'websocket-loopback') {
          websocket = websocket.then(() => this.execute(test))
          rows[i] = await websocket
        } else rows[i] = await this.execute(test)
      }
    }
    const capacity = Math.max(1, Math.floor(process.availableMemory() / process.memoryUsage.rss()))
    await Promise.all(Array.from({ length: Math.min(availableParallelism(), capacity, tests.length) }, next))
    return rows
  }

  async reset() {}
  async dispose() {}
}
