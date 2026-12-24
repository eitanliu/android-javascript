import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const output = join(process.argv[2], 'pi-ai')
const testing = process.argv[3] === 'test'
const files = new Set()
const packages = new Set()
const root = fileURLToPath(new URL('.', import.meta.url))

// 只跟踪 Node 实际加载的文件，保留源码、包边界、条件导出与 JSON 模型目录，交给运行库自行解析。
const hooks = registerHooks({
  load(url, context, next) {
    if (url.startsWith('file:')) {
      const file = relative(root, fileURLToPath(url)).split(sep).join('/')
      if (!file.startsWith('node_modules/')) throw Error('Unexpected npm source ' + file)
      files.add(file)
      const dir = /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file)[0]
      packages.add(dir)
      for (let parent = dirname(file); parent.length >= dir.length; parent = dirname(parent)) {
        const manifest = parent + '/package.json'
        if (existsSync(manifest)) files.add(manifest)
      }
    }
    return next(url, context)
  },
})
try {
  await import('@earendil-works/pi-ai')
  await import('@earendil-works/pi-ai/providers/all')
  if (testing) {
    await import('@earendil-works/pi-ai/api/openai-responses')
    await import('@earendil-works/pi-ai/api/openai-completions')
    await import('@earendil-works/pi-ai/api/anthropic-messages')
  }
} finally {
  hooks.deregister()
}

const notices = []
for (const dir of [...packages].sort()) {
  const { name, version } = JSON.parse(await readFile(dir + '/package.json', 'utf8'))
  // Pi 的 npm 包只声明 MIT，完整许可取自对应版本的上游仓库。
  const license = name.startsWith('@earendil-works/') ? 'LICENSE.pi' : dir + '/LICENSE'
  notices.push(name + '@' + version + '\n' + await readFile(license, 'utf8'))
  if (name === '@earendil-works/pi-schema') {
    notices.push(await readFile(dir + '/THIRD_PARTY_NOTICES/typebox-LICENSE', 'utf8'))
  }
}
files.add('lookup.mjs')
if (testing) {
  files.add('test/offline.mjs')
  files.add('test/exchange.mjs')
}
const modules = Object.fromEntries(await Promise.all([...files].sort().map(async key => [key, await readFile(key, 'utf8')])))
await mkdir(output, { recursive: true })
await writeFile(join(output, 'project.json'), JSON.stringify(modules))
await writeFile(join(output, 'NOTICE.txt'), notices.join('\n\n'))
if (testing) {
  const { offline } = await import('./test/offline.mjs')
  const { replies, expected, refusal } = await import('./test/responses.mjs')
  await writeFile(join(output, 'expected.json'), JSON.stringify(await offline()))
  await writeFile(join(output, 'responses.json'), JSON.stringify({ replies, expected, refusal }))
}
