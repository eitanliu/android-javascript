import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

export const root = fileURLToPath(new URL('../../', import.meta.url))
export const report = resolve(root, '../../../build/pi-durable/1.12.0')
const runner = 'com.eitanliu.javascript.test'

// 每次启动一个干净的 Node，主目录、当前目录和临时文件都放进本次临时空间。
export async function native(job, connection) {
  const folder = await mkdtemp(join(tmpdir(), 'durable-example-'))
  try {
    const cwd = join(folder, 'workspace')
    await mkdir(join(cwd, 'tmp'), { recursive: true })
    const scripts = join(folder, 'test')
    await mkdir(scripts)
    for (const base of [scripts, folder]) await symlink(join(root, 'node_modules'), join(base, 'node_modules'), 'dir')
    const file = join(scripts, 'example.mjs')
    await writeFile(file, job.body)
    if (job.worker) await writeFile(join(scripts, 'image-worker.mjs'), job.worker)
    if (job.fixtures) {
      await mkdir(join(scripts, 'fixtures'))
      for (const [name, source] of Object.entries(job.fixtures)) await writeFile(join(scripts, 'fixtures', name), source)
    }
    const entry = join(folder, 'run.mjs')
    await writeFile(entry, `
      import { readFileSync } from 'node:fs'
      import { registerHooks } from 'node:module'
      import { observe } from ${JSON.stringify(new URL('./observe.mjs', import.meta.url).href)}
      const { options, exclude } = JSON.parse(readFileSync(0, 'utf8'))
      if (exclude) registerHooks({
        resolve(name, context, next) {
          if (name === exclude || name.startsWith(exclude + '/')) throw Error('Unexpected dependency ' + name)
          return next(name, context)
        },
      })
      const output = await observe(...options)
      process.stdout.write(JSON.stringify(output))
    `)
    const options = [pathToFileURL(file).href, job.args, connection ?? job.transport]
    // 使用文件入口，避免把 --input-type 传给示例启动的文件 Worker。
    const output = execFileSync(process.execPath, [entry], {
      cwd, env: { HOME: folder, TMPDIR: folder, PATH: '/usr/bin:/bin' },
      encoding: 'utf8', timeout: 180000, input: JSON.stringify({ options, exclude: job.exclude }), stdio: 'pipe',
    })
    return JSON.parse(output)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

export async function device(serial, jobs, connection) {
  const adb = (args, input) => execFileSync('adb', ['-s', serial, ...args], { input, encoding: 'utf8', timeout: 45000 })
  const ticket = randomUUID()
  const path = 'cache/examples-' + ticket
  const shell = (command, input) => adb(['shell', '-T', 'run-as ' + runner + ' sh -c \'' + command + '\''], input)
  try {
    shell('cat > ' + path, JSON.stringify(jobs))
    const args = [
      '-s', serial, 'shell', 'am', 'instrument', '-w', '-e', 'durableExamples', ticket,
      ...(connection ? ['-e', 'live', 'true'] : []),
      '-e', 'class', 'com.eitanliu.javascript.PiDocumentTest#compareExamples',
      runner + '/androidx.test.runner.AndroidJUnitRunner',
    ]
    if (connection) shell('mkfifo ' + path + '.pipe')
    const running = promisify(execFile)('adb', args)
    if (connection) {
      // 启动参数和离线任务文件都不带凭据。只对这批用例创建的应用私有 FIFO 写入一次。
      const pipe = path + '.pipe'
      shell('test -p ' + pipe + ' && cat > ' + pipe, JSON.stringify(connection) + '\n')
    }
    const { stdout: result } = await running
    assert.match(result, /OK \(1 test\)/, result)
    return JSON.parse(shell('cat ' + path + '.json'))
  } finally {
    shell('rm -f ' + path + ' ' + path + '.json ' + path + '.pipe')
  }
}
