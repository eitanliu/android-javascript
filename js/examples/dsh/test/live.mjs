import { fork } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { configuration } from '../../pi-ai/live.mjs'
import './assets/dsh-conversation.mjs'

const model = 'deepseek-flash'
const protocols = ['anthropic-messages', 'openai-responses']

async function native(api, cwd) {
  const source = await readFile(new URL('../../../../local.properties', import.meta.url), 'utf8')
  const config = configuration(source, { api, model })
  const paragraph = await readFile(new URL('../../pi-roam/test/assets/stream-passage.txt', import.meta.url), 'utf8')
  const proof = String(randomInt(10000000, 100000000))
  await writeFile(join(cwd, 'proof.txt'), proof)
  const { start } = await import('../host.mjs')
  const app = await start(cwd)
  try {
    const result = await globalThis.verifyDshConversation(app.ctx, config, cwd, paragraph.trim(), proof)
    return { version: app.version, ...result }
  } finally {
    await app.close()
  }
}

// 子进程只交付计数和错误代码。插件、模型和凭据服务的原始输出不进入测试报告。
async function verifyNative(api) {
  const name = '@deepseek-ai/node-addon-system-' + process.platform + '-' + process.arch
  try {
    import.meta.resolve(name + '/package.json')
  } catch {
    throw Error('MISSING_NATIVE_FLOCK')
  }
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-live-')))
  try {
    const cwd = join(home, 'workspace')
    await mkdir(cwd)
    await symlink(new URL('../node_modules', import.meta.url), join(home, 'node_modules'), 'dir')
    const child = fork(new URL(import.meta.url), ['--live', '--peer', '--api', api], {
      cwd, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], timeout: 240000,
      env: { PATH: process.env.PATH, HOME: home, DSH_HOME: join(home, '.dsh'), DSH_TELEMETRY_DISABLED: '1' },
    })
    return await new Promise((resolve, reject) => {
      let receipt
      child.on('message', message => { receipt = message })
      child.once('error', reject)
      child.once('exit', code => {
        if (code !== 0 || !receipt?.tool) reject(Error(receipt?.error ?? 'NODE_FAILED'))
        else resolve(receipt)
      })
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

function diagnostic(error) {
  if (/^[A-Z_0-9]+$/.test(error.message)) return error.message
  const line = error.stack?.match(/dsh-conversation\.mjs:(\d+)/)?.[1]
  return line ? 'DSH_FAILED_AT_' + line : 'DSH_TEST_FAILED'
}

const { values } = parseArgs({
  options: { live: { type: 'boolean' }, api: { type: 'string' }, peer: { type: 'boolean' } },
})
if (!values.live) throw Error('Use --live to run actual inference')
if (values.api && !protocols.includes(values.api)) throw Error('INVALID_API')
if (values.peer && process.send) {
  try {
    process.send(await native(values.api, process.cwd()))
  } catch (error) {
    process.send({ error: diagnostic(error) })
    process.exitCode = 1
  } finally {
    process.disconnect()
  }
} else {
  for (const api of values.api ? [values.api] : protocols) {
    try {
      console.log('Node.js', process.version, JSON.stringify(await verifyNative(api)))
    } catch (error) {
      console.error(api, diagnostic(error))
      process.exitCode = 1
    }
  }
}
