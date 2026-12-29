import { execFile, fork } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { configuration } from '../../pi-ai/live.mjs'
import './assets/http-mcp.mjs'
import './assets/workspace-turns.mjs'

// 两次启动各用独立的 Node 进程。SDK 用例只加载模型、工具和存储，不启动 Roam 服务。
async function run({ directory, api, previous, proof, home, mcp, sdk }) {
  const source = await readFile(new URL('../../../../local.properties', import.meta.url), 'utf8')
  const config = configuration(source, { api, model: 'deepseek-flash' })
  const { baseUrl, model, apiKey } = config
  const state = join(directory, 'state')
  const settings = join(directory, 'config')
  process.env.HOME = home
  const progress = stage => process.send({ stage })
  if (sdk) {
    const { provider } = await import('../../pi-ai/chat.mjs')
    await import('./assets/sdk-workspace.mjs')
    return globalThis.verifySdkWorkspace({
      ...config, sdk, home, directory: state, mcp, proof, previous,
    }, provider, progress)
  }
  const { openServer } = await import('../server.mjs')
  await import('./assets/roam-conversation.mjs')
  await mkdir(settings, { recursive: true })
  const provider = {
    name: 'Pi AI', api, baseUrl, models: [{ id: model, name: model, input: ['text'], reasoning: false }],
  }
  // 登录 Shell 的变量与当前 Node 进程的环境分开。与设备一样按 models.json 的字面量规则交付。
  if (apiKey) provider.apiKey = apiKey.replaceAll('$', () => '$$').replace(/^!/, () => '$!')
  await writeFile(join(settings, 'models.json'), JSON.stringify({ providers: { android: provider } }))
  if (mcp) {
    const mcpServers = {
      workspace: { command: process.execPath, args: ['workspace-mcp.mjs'], cwd: home },
      counter: { url: mcp },
    }
    await writeFile(join(settings, 'mcp.json'), JSON.stringify({ mcpServers }))
  }
  const server = await openServer(state, home, {}, settings)
  try {
    process.send({ stage: 'started' })
    if (!await server.verifyConnection(config)) throw Error('INVALID_CONNECTION')
    process.send({ stage: 'verified' })
    const paragraph = !mcp && !previous
      ? (await readFile(new URL('./assets/stream-passage.txt', import.meta.url), 'utf8')).trim()
      : undefined
    return await globalThis.verifyRoam(server, { home, model, proof, previous, tools: !!mcp, paragraph }, progress)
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
      if (code || !reply?.rounds || (!input.sdk && !reply.session)) reject(Error(reply?.error ?? 'PEER_EXIT'))
      else resolve(reply)
    })
    child.send(input)
  })
}

function check(result, api, workspace, resumed, sdk) {
  const phases = resumed ? ['resume'] : workspace ? ['read', 'write', 'edit', 'bash', 'stdio', 'http'] : ['stream', 'tool']
  if (resumed && !(result.history > 0)) throw Error('MISSING_HISTORY')
  if (resumed && workspace && result.history !== (sdk === 'ai' ? 24 : 25)) throw Error('INCOMPLETE_HISTORY')
  if (result.rounds.length !== phases.length) throw Error('INCOMPLETE_ROUNDS')
  for (const [index, item] of result.rounds.entries()) {
    if (item.phase !== phases[index] || item.api !== api || item.model !== 'deepseek-flash' ||
        item.stop !== 'stop' || !item.match) throw Error('WRONG_REPLY')
    const tools = item.phase === 'stream' || item.phase === 'resume' ? 0 : 1
    if (item.calls !== tools || item.results !== tools) throw Error('TOOL_MISMATCH')
    if ((item.phase === 'read' || item.phase === 'tool') && item.reads !== 1) throw Error('READ_MISMATCH')
    if (workspace && !resumed) {
      const mcp = { stdio: 'mcp__workspace__inspect', http: 'mcp__counter__finish' }[item.phase]
      const nested = sdk === 'ai' ? undefined : mcp
      if (item.tool !== (nested ? 'codemode' : mcp ?? item.phase) || item.nested !== nested ||
          item.ok !== true || item.verified !== true) throw Error('UNVERIFIED_TOOL')
    }
    if (item.phase === 'stream' && (!item.partial || !item.ordered)) throw Error('NO_INTERMEDIATE_TEXT')
  }
}

function checkMcp(events, tool) {
  const methods = events.map(item => item.method)
  const calls = events.filter(item => item.method === 'tools/call')
  if (!['initialize', 'notifications/initialized', 'tools/list', 'tools/call'].every(method => methods.includes(method)) ||
      calls.length !== 1 || calls[0].name !== tool) throw Error('MCP_EXCHANGE_FAILED')
  return calls[0]
}

async function verify(api, tools, workspace, sdk) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'roam-live-')))
  let home
  let service
  try {
    const base = workspace ?? (tools ? fileURLToPath(new URL('../../../../build/roam-tools/work', import.meta.url)) : directory)
    if (!workspace) await mkdir(base, { recursive: true })
    home = await realpath(await mkdtemp(join(base, 'roam-test-')))
    const proof = String(randomInt(10000000, 100000000))
    const path = join(home, 'proof.txt')
    await writeFile(path, proof)
    if (tools) {
      service = await globalThis.openTestMcp()
      await copyFile(new URL('./assets/workspace-mcp.mjs', import.meta.url), join(home, 'workspace-mcp.mjs'))
    }
    const options = { directory, api, home, mcp: service?.url, sdk }
    const initial = await peer({ ...options, proof })
    console.log(api, JSON.stringify({ history: initial.history, rounds: initial.rounds }))
    check(initial, api, tools, false, sdk)
    if (tools) {
      const log = await readFile(join(home, 'stdio.jsonl'), 'utf8')
      checkMcp(log.trim().split('\n').map(line => JSON.parse(line)), 'inspect')
      if (checkMcp(service.events, 'finish').value !== Number(proof) + 3) throw Error('MCP_INPUT_MISMATCH')
      for (const name of ['task.txt', 'checked.txt']) {
        const file = join(home, name)
        if ((await readFile(file, 'utf8')).trimEnd() !== 'ticket=' + proof + ' stage=ready') throw Error('CONTENT_MISMATCH')
        await rm(file)
      }
    }
    await rm(path)
    const answer = tools ? String(Number(proof) + 20) : proof
    const restored = await peer({ ...options, proof: answer, previous: sdk ? true : initial.session })
    console.log(api, JSON.stringify({ history: restored.history, rounds: restored.rounds }))
    check(restored, api, tools, true, sdk)
    if (!sdk && (initial.session !== restored.session || initial.conversation !== restored.conversation)) {
      throw Error('SESSION_CHANGED')
    }
  } finally {
    await service?.close()
    if (home) await rm(home, { recursive: true, force: true })
    await rm(directory, { recursive: true, force: true })
  }
}

// 仪器测试使用与日常导入相同的私有管道。宿主只转发计数和阶段，不回显 adb 的原始输出。
async function verifyDevice(serial, api, memory, tools, sdk) {
  const run = promisify(execFile)
  const app = 'com.eitanliu.javascript.sample'
  const id = randomUUID()
  const adb = args => run('adb', ['-s', serial, 'shell', ...args], { timeout: 300000 })
  const instrument = phase => adb([
    'am', 'instrument', '-w', '-e', 'class', app + '.RoamLiveTest#conversation',
    '-e', 'live', 'true', '-e', 'case', id, '-e', 'phase', phase, '-e', 'tools', String(!!tools),
    '-e', 'suite', sdk ?? 'roam',
    app + '.test/androidx.test.runner.AndroidJUnitRunner',
  ])
  async function recover(file) {
    const deadline = Date.now() + 230000
    while (Date.now() < deadline) {
      const result = await adb(['run-as', app, 'cat', file]).catch(() => null)
      if (result?.stdout) {
        try {
          return JSON.parse(result.stdout)
        } catch {
          // 回执仍在写入，继续等同一轮结果。
        }
      }
      const active = await adb(['pidof', app]).catch(error => error.code === 1 ? { stdout: '' } : null)
      if (active && !active.stdout.trim()) break
      await delay(500)
    }
    return []
  }
  let done = false
  try {
    for (const phase of memory ? ['memory'] : ['start', 'resume']) {
      let ended = false
      let delivered = phase === 'resume'
      const result = instrument(phase).catch(() => null).finally(() => { ended = true })
      const deadline = Date.now() + 60000
      while (!delivered && !ended && Date.now() < deadline) {
        // 上次异常退出可能留下命名管道，等本轮测试目录和管道同时就绪再交付配置。
        const command = "'test -d cache/roam-live-" + id + " && test -p cache/pi-ai-import'"
        const open = await adb(['run-as', app, 'sh', '-c', command]).then(() => true, () => false)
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
      const receipt = 'cache/roam-result-' + id + '-' + phase + '.json'
      const { stdout = '' } = await result ?? {}
      const lines = stdout.split(/\r?\n/)
      for (const line of lines) {
        const stage = /^Roam step ([a-z-]+)$/.exec(line)
        if (stage) console.log(api, phase, sdk ?? 'Roam', 'step', stage[1])
      }
      const passed = /^OK \(1 test\)/m.test(stdout)
      const stored = !passed && delivered && !stdout.includes('FAILURES!!!') ? await recover(receipt) : []
      const counts = stored.length ? stored : lines.flatMap(line => {
        const match = /^Roam suite=(\w+) history=(\d+) rounds=(\[.*\])$/.exec(line)
        return match ? [{ suite: match[1], history: Number(match[2]), rounds: JSON.parse(match[3]) }] : []
      })
      if (!delivered) throw Error('DEVICE_IMPORT_FAILED')
      if ((!passed && !stored.length) || counts.length !== (memory ? 2 : 1)) {
        const reason = stdout.match(/Uncaught Error: ([A-Z_]+)\b/)?.[1]
        throw Error(reason ?? 'DEVICE_' + phase.toUpperCase() + '_FAILED')
      }
      for (const [index, item] of counts.entries()) {
        if (item.suite !== (sdk ?? 'roam')) throw Error('WRONG_SUITE')
        console.log(api, phase, (sdk ?? 'Roam') + ' history=' + item.history + ' rounds=' + JSON.stringify(item.rounds))
        check(item, api, tools, phase === 'resume' || index === 1, sdk)
      }
      if (stored.length) console.log(api, phase, 'verified on device after reconnect')
      await adb(['run-as', app, 'rm', receipt])
    }
    done = true
  } finally {
    if (!done) {
      // ADB 暂时断开时先等同一序列号恢复。只重试清理，不能自动重放已扣费的模型请求。
      await run('adb', ['-s', serial, 'wait-for-device'], { timeout: 20000 }).catch(() => {})
      const cleaned = await instrument('clean').catch(() => null)
      if (!cleaned?.stdout.includes('OK (1 test)')) console.error('DEVICE_CLEANUP_FAILED')
    }
  }
}

function diagnostic(e) {
  if (/^pi\.[a-z0-9.-]+$/.test(e?.code)) return e.code
  const reason = /^[A-Z_]+$/.test(e?.message) ? e.message : e?.name
  const line = e?.stack?.match(/(?:roam-conversation|sdk-workspace|workspace-turns)\.mjs:(\d+)/)?.[1]
  return [reason || 'FAILED', line].filter(Boolean).join(' ')
}

const { values } = parseArgs({
  options: {
    live: { type: 'boolean' }, peer: { type: 'boolean' }, api: { type: 'string' },
    device: { type: 'string' }, memory: { type: 'boolean' },
    tools: { type: 'boolean' }, workspace: { type: 'string' }, sdk: { type: 'string' },
  },
})
if (!values.live) throw Error('Use --live to run actual inference')
if (values.sdk !== undefined && (!values.tools || !['ai', 'durable'].includes(values.sdk))) {
  throw Error('Use --tools --sdk ai or --tools --sdk durable')
}
if (values.memory && !values.device) throw Error('Use --memory with --device SERIAL')
if (values.workspace !== undefined && (!values.workspace || !values.tools || values.device)) {
  throw Error('Use --workspace DIRECTORY with native --tools only. Android uses the selected working directory.')
}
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
      if (values.sdk) console.log(api, 'SDK', values.sdk)
      if (values.device) await verifyDevice(values.device, api, values.memory, values.tools, values.sdk)
      else await verify(api, values.tools, values.workspace, values.sdk)
    } catch (error) {
      console.error(api, /^[A-Za-z_.-]+( \d+)?$/.test(error.message) ? error.message : diagnostic(error))
      process.exitCode = 1
    }
  }
}
