import { dirname } from 'node:path'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { getOrThrow } from '@earendil-works/pi-durable/env'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { createNodePiImages } from '@earendil-works/pi-durable/images/pi-images/node'
import { IndexedDbStorage } from '@earendil-works/pi-durable/storage/indexeddb'
import { DEFAULT_IMAGE_LIMITS } from '@earendil-works/pi-durable/tools'

// 与浏览器或云平台绑定的功能在注入测试驱动前单独检查，避免把驱动的能力算给系统。
export async function environment(cwd) {
  const env = new NodeExecutionEnv({ cwd })
  const status = { stdout: '', stderr: '' }
  const git = await env.exec(['git', 'status', '--porcelain=v2', '-z'], {
    onOutput(text, _, { stream }) {
      status[stream] += text
    },
  }, context)
  const started = Promise.withResolvers()
  const child = env.exec('echo started; sleep 30', {
    onOutput(text) {
      if (text.includes('started')) started.resolve()
    },
  }, context)
  try {
    await Promise.race([started.promise, child.then(() => { throw Error('Command did not start') })])
  } finally {
    await env.cleanup(context)
  }
  const exit = getOrThrow(await child).exitCode
  const database = await IndexedDbStorage.open('test-durable').then(async db => {
    await db.close(context)
    return 'available'
  }, error => error.message)
  return {
    exit, database, listFiles: typeof env.listFiles,
    git: git.ok ? { code: git.value.exitCode, ...status } : git.error.code,
  }
}

// 只改变输出字节的生产者，检查命令输出的跨块解码、二进制内容和超过阈值后的完整落盘。
export async function commandOutput(cwd) {
  const env = new NodeExecutionEnv({ cwd })
  const read = async command => {
    const result = getOrThrow(await env.exec(command, {
      spill: { afterBytes: 1, afterLines: 10 },
    }, context))
    if (result.exitCode !== 0 || !result.spillPath) throw Error('Missing command output')
    try {
      return getOrThrow(await env.readBinaryFile(result.spillPath, context))
    } finally {
      getOrThrow(await env.remove(dirname(result.spillPath), { recursive: true }, context))
    }
  }
  let text = ''
  try {
    const run = getOrThrow(await env.exec("printf '\\360\\237'; sleep 0.1; printf '\\230\\200'", {
      onOutput(chunk) { text += chunk },
    }, context))
    if (run.exitCode !== 0) throw Error('Command failed')
    const bytes = await read("printf '\\146\\200\\000\\157'")
    const large = await read("head -c 500000 /dev/zero | tr '\\000' x")
    return { text, bytes: [...bytes], size: large.length, uniform: large.every(byte => byte === 120) }
  } finally {
    await env.cleanup(context)
  }
}

// 使用真实 GIF 和图像处理器。两次请求共享实例，空闲释放后再打开，等待实际释放回调。
export async function imageLifetime() {
  let drops = 0
  let next = Promise.withResolvers()
  const images = await createNodePiImages({
    worker: false,
    idleMs: 20,
    onDropped() {
      drops++
      next.resolve()
    },
  })
  const data = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  async function prepare() {
    const image = await images.prepare(Buffer.from(data, 'base64'), 'image/gif', DEFAULT_IMAGE_LIMITS)
    if (image?.data !== data || image?.mimeType !== 'image/gif') throw Error('Image mismatch')
  }
  await Promise.all([prepare(), prepare()])
  await next.promise
  next = Promise.withResolvers()
  await prepare()
  await next.promise
  const timers = () => process.getActiveResourcesInfo().filter(type => type === 'Timeout').length
  const active = timers()
  const retained = await createNodePiImages({ worker: false, idleMs: 3600000 })
  const gif = await retained.prepare(Buffer.from(data, 'base64'), 'image/gif', DEFAULT_IMAGE_LIMITS)
  if (gif?.mimeType !== 'image/gif' || timers() > active) throw Error('Referenced idle timer')
  return drops
}
