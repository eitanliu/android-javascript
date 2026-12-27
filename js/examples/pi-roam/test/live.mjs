import { execFile, fork } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { configuration } from '../../pi-ai/live.mjs'
import { openServer } from '../server.mjs'
import './assets/roam-conversation.mjs'

// 真实推理仅由显式命令启动。两次启动各用独立的 Node 进程、服务实例和发布包 Worker。
async function run({ directory, api, previous, proof }) {
  const source = await readFile(new URL('../../../../local.properties', import.meta.url), 'utf8')
  const config = configuration(source, { api, model: 'deepseek-flash' })
  const { baseUrl, model, apiKey } = config
  const state = join(directory, 'state')
  const home = join(directory, 'home')
  const settings = join(directory, 'config')
  process.env.HOME = home
  await mkdir(settings, { recursive: true })
  const provider = {
    name: 'Pi AI', api, baseUrl, models: [{ id: model, name: model, input: ['text'], reasoning: false }],
  }
  // 登录 Shell 的变量与当前 Node 进程的环境分开。与设备一样按 models.json 的字面量规则交付。
  if (apiKey) provider.apiKey = apiKey.replaceAll('$', () => '$$').replace(/^!/, () => '$!')
  await writeFile(join(settings, 'models.json'), JSON.stringify({ providers: { android: provider } }))
  const server = await openServer(state, home, {}, settings)
  try {
    process.send({ stage: 'started' })
    if (!await server.verifyConnection(config)) throw Error('INVALID_CONNECTION')
    process.send({ stage: 'verified' })
    return await globalThis.verifyRoam(server, { home, model, proof, previous }, stage => process.send({ stage }))
  } finally {
    await server.close()
  }
}

function peer(input) {
  return new Promise((resolve, reject) => {
    const child = fork(new URL(import.meta.url), ['--live', '--peer'], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], timeout: 210000,
    })
    let reply
    child.on('message', data => {
      if (data.stage) console.log(input.api, input.previous ? 'reopen' : 'create', data.stage)
      else reply = data
    })
    child.once('error', reject)
    child.once('exit', code => {
      if (code || !reply?.session) reject(Error(reply?.error ?? 'PEER_EXIT'))
      else resolve(reply)
    })
    child.send(input)
  })
}

function check(result, api, phases) {
  console.log(api, JSON.stringify({ history: result.history, rounds: result.rounds }))
  if (result.rounds.length !== phases.length) throw Error('INCOMPLETE_ROUNDS')
  for (const [index, item] of result.rounds.entries()) {
    if (item.phase !== phases[index] || item.api !== api || item.model !== 'deepseek-flash' ||
        item.stop !== 'stop' || !item.match) throw Error('WRONG_REPLY')
    const tools = item.phase === 'tool' ? 1 : 0
    if (item.calls !== tools || item.results !== tools || item.reads !== tools) throw Error('TOOL_MISMATCH')
    if (item.phase === 'stream' && (!item.partial || !item.ordered)) throw Error('NO_INTERMEDIATE_TEXT')
  }
}

async function verify(api) {
  const directory = await mkdtemp(join(tmpdir(), 'roam-live-'))
  try {
    const home = join(directory, 'home')
    await mkdir(home)
    const proof = String(randomInt(10000000, 100000000))
    const path = join(home, 'proof.txt')
    await writeFile(path, proof)
    const initial = await peer({ directory, api, proof })
    check(initial, api, ['stream', 'tool'])
    await rm(path)
    const restored = await peer({ directory, api, proof, previous: initial.session })
    check(restored, api, ['resume'])
    if (initial.session !== restored.session || initial.conversation !== restored.conversation) throw Error('SESSION_CHANGED')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

// 仪器测试使用与日常导入相同的私有管道。宿主只转发计数和阶段，不回显 adb 的原始输出。
async function verifyDevice(serial, api, memory) {
  const run = promisify(execFile)
  const app = 'com.eitanliu.javascript.sample'
  const id = randomUUID()
  const adb = args => run('adb', ['-s', serial, 'shell', ...args], { timeout: 300000 })
  const instrument = phase => adb([
    'am', 'instrument', '-w', '-e', 'class', app + '.RoamLiveTest#conversation',
    '-e', 'live', 'true', '-e', 'case', id, '-e', 'phase', phase,
    app + '.test/androidx.test.runner.AndroidJUnitRunner',
  ])
  let done = false
  try {
    for (const phase of memory ? ['memory'] : ['start', 'resume']) {
      let ended = false
      let delivered = phase === 'resume'
      const result = instrument(phase).catch(() => null).finally(() => { ended = true })
      const deadline = Date.now() + 60000
      while (!delivered && !ended && Date.now() < deadline) {
        const open = await adb(['run-as', app, 'test', '-p', 'cache/pi-ai-import']).then(() => true, () => false)
        if (open) {
          await run(process.execPath, [
            fileURLToPath(new URL('../../pi-ai/live.mjs', import.meta.url)),
            '--properties', fileURLToPath(new URL('../../../../local.properties', import.meta.url)),
            '--api', api, '--model', 'deepseek-flash', '--device', serial,
          ]).then(() => { delivered = true }, () => {})
          break
        }
        await delay(200)
      }
      const { stdout = '' } = await result ?? {}
      const counts = stdout.split(/\r?\n/).filter(line => line.startsWith('Roam history='))
      for (const line of counts) console.log(api, phase, line)
      if (!delivered) throw Error('DEVICE_IMPORT_FAILED')
      if (!/^OK \(1 test\)/m.test(stdout) || counts.length !== (memory ? 2 : 1)) {
        throw Error('DEVICE_' + phase.toUpperCase() + '_FAILED')
      }
    }
    done = true
  } finally {
    if (!done) {
      const cleaned = await instrument('clean').catch(() => null)
      if (!cleaned?.stdout.includes('OK (1 test)')) console.error('DEVICE_CLEANUP_FAILED')
    }
  }
}

function diagnostic(e) {
  if (/^pi\.[a-z0-9.-]+$/.test(e?.code)) return e.code
  const reason = /^[A-Z_]+$/.test(e?.message) ? e.message : e?.name
  const line = e?.stack?.match(/roam-conversation\.mjs:(\d+)/)?.[1]
  return [reason || 'FAILED', line].filter(Boolean).join(' ')
}

const { values } = parseArgs({
  options: {
    live: { type: 'boolean' }, peer: { type: 'boolean' }, api: { type: 'string' },
    device: { type: 'string' }, memory: { type: 'boolean' },
  },
})
if (!values.live) throw Error('Use --live to run actual inference')
if (values.memory && !values.device) throw Error('Use --memory with --device SERIAL')
if (values.peer && process.send) {
  process.once('message', async input => {
    try {
      process.send(await run(input))
    } catch (error) {
      process.send({ error: diagnostic(error) })
      process.exitCode = 1
    } finally {
      process.disconnect()
    }
  })
} else {
  const protocols = ['openai-responses', 'anthropic-messages']
  if (values.api && !protocols.includes(values.api)) throw Error('INVALID_API')
  for (const api of values.api ? [values.api] : protocols) {
    try {
      if (values.device) await verifyDevice(values.device, api, values.memory)
      else await verify(api)
    } catch (error) {
      console.error(api, /^[A-Za-z_.-]+( \d+)?$/.test(error.message) ? error.message : diagnostic(error))
      process.exitCode = 1
    }
  }
}
