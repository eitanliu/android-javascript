import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { configuration } from '../../live.mjs'
import { comparable } from './compare.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const report = resolve(root, '../../../build/pi-durable')
const name = '@earendil-works/pi-durable'
const runner = 'com.eitanliu.javascript.test'
const { values } = parseArgs({
  options: {
    source: { type: 'string' },
    device: { type: 'string' },
    only: { type: 'string' },
    live: { type: 'boolean' },
    properties: { type: 'string', default: 'local.properties' },
    model: { type: 'string', default: 'deepseek-flash' },
  },
})

// 官方 v1.11.0 (968e93846beaa5c881d32ed95dd8b7be072e323f) 的 test/examples。
// 用文件名和原始字节共同校验。只移除类型，把工作区源码入口映射到包自己声明的发布入口。
async function examples(directory) {
  const manifest = JSON.parse(await readFile(join(root, 'node_modules', name, 'package.json')))
  assert.equal(manifest.version, '1.11.0')
  const exports = new Map(Object.entries(manifest.exports).map(([key, item]) => [
    item.source, name + key.slice(1),
  ]))
  const hash = createHash('sha256')
  const files = (await readdir(directory)).filter(file => file.endsWith('.ts')).sort()
  const inputs = new Map()
  for (const file of files) {
    const contents = await readFile(join(directory, file))
    hash.update(file + '\0').update(contents).update('\0')
    inputs.set(file, contents.toString())
  }
  assert.equal(hash.digest('hex'), '27f59083a06db86b8d8f69620f973731f17e401b9fffb033aaef27c47aea25f1')
  const selected = values.live ? ['15'] : values.only?.split(',')
  const jobs = []
  for (const [file, source] of inputs) {
    const id = file.slice(0, 2)
    if (selected && !selected.includes(id)) continue
    const body = stripTypeScriptTypes(source).replace(/from "\.\.\/\.\.\/(src\/[^"]+)"/g, (_, path) => {
      const specifier = exports.get('./' + path)
      assert.ok(specifier, 'Missing published entry for ' + path)
      return 'from "' + specifier + '"'
    })
    const key = file.slice(0, -3)
    if (id === '18') {
      for (const mode of ['ops', 'state']) {
        for (const storage of ['memory', 'jsonl', 'sqlite']) {
          jobs.push({ key: key + '-' + mode + '-' + storage, body, args: ['--' + mode, '--storage', storage] })
        }
      }
    } else {
      jobs.push({ key, body, args: [], transport: id === '15' ? 'fixture' : undefined })
    }
  }
  if (selected) assert.deepEqual([...new Set(jobs.map(job => job.key.slice(0, 2)))], selected.sort())
  return jobs
}

// 每次启动一个干净的 Node，主目录、当前目录和临时文件都放进本次临时空间。
async function native(job, connection) {
  const folder = await mkdtemp(join(tmpdir(), 'durable-example-'))
  try {
    const cwd = join(folder, 'workspace')
    await mkdir(join(cwd, 'tmp'), { recursive: true })
    await symlink(join(root, 'node_modules'), join(folder, 'node_modules'), 'dir')
    const file = join(folder, 'example.mjs')
    await writeFile(file, job.body)
    const script = `
      import { readFileSync } from 'node:fs'
      import { observe } from ${JSON.stringify(new URL('./observe.mjs', import.meta.url).href)}
      const output = await observe(...JSON.parse(readFileSync(0, 'utf8')))
      process.stdout.write(JSON.stringify(output))
    `
    const options = [pathToFileURL(file).href, job.args, connection ?? job.transport]
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd, env: { HOME: folder, TMPDIR: folder, PATH: '/usr/bin:/bin' },
      encoding: 'utf8', timeout: connection ? 180000 : 90000, input: JSON.stringify(options), stdio: 'pipe',
    })
    return JSON.parse(output)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

async function device(jobs, connection) {
  const adb = (args, input) => execFileSync('adb', ['-s', values.device, ...args], { input, encoding: 'utf8', timeout: 45000 })
  const ticket = randomUUID()
  const path = 'cache/examples-' + ticket
  const shell = (command, input) => adb(['shell', '-T', 'run-as ' + runner + ' sh -c \'' + command + '\''], input)
  try {
    shell('cat > ' + path, JSON.stringify(jobs))
    const args = [
      '-s', values.device, 'shell', 'am', 'instrument', '-w', '-e', 'durableExamples', ticket,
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

assert.ok(values.source, 'Specify --source pointing to packages/durable/test/examples at v1.11.0')
const jobs = await examples(resolve(values.source))
await mkdir(report, { recursive: true })
if (values.live) {
  const config = configuration(await readFile(values.properties, 'utf8'), { model: values.model, api: 'openai-responses' })
  const [job] = jobs
  const side = values.device ? 'android' : 'node'
  const result = values.device ? (await device(jobs, config))[job.key] : await native(job, config)
  if (result.failure) throw Error('Device execution failed')
  await writeFile(join(report, 'live-' + side + '.json'), JSON.stringify(result))
  console.log(side, result)
  assert.deepEqual(result.requests, [{ model: config.model, stream: true, status: 200 }])
  assert.ok(result.completed && result.length > 0 && result.updates > 0)
  process.exit(0)
}
const expected = {}
for (const job of jobs) {
  try {
    expected[job.key] = await native(job)
    comparable(job.key, expected[job.key])
    console.log('Node.js', job.key)
  } catch (error) {
    console.error(job.key, error.stderr || error.message)
    process.exitCode = 1
  }
}
await writeFile(join(report, 'node.json'), JSON.stringify(expected, null, 2))
if (values.device) {
  const actual = await device(jobs)
  await writeFile(join(report, 'android.json'), JSON.stringify(actual, null, 2))
  for (const { key } of jobs) {
    try {
      assert.ok(expected[key] && actual[key], 'Missing result')
      assert.deepEqual(comparable(key, actual[key]), comparable(key, expected[key]))
      console.log('Android', key)
    } catch (error) {
      console.error(key, error.message.slice(0, 1000))
      process.exitCode = 1
    }
  }
}
