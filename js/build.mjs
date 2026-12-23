import { build } from 'esbuild'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { STATUS_CODES } from 'node:http'
import { kStringMaxLength } from 'node:buffer'
import { getSystemErrorMap, inspect } from 'node:util'

const page = process.argv[3] === 'webview'
const output = (process.argv[2] ?? '../build/javascript-test') + (page ? '/eitan/webview' : '/eitan/javascript')
const result = await build({
  entryPoints: [page ? 'src/execute.js' : 'src/index.js'],
  globalName: page ? 'scriptBody' : undefined,
  outfile: output + '/bootstrap.js',
  bundle: true,
  // 沙箱没有浏览器内建对象，选择可以独立运行的入口。
  platform: 'neutral',
  mainFields: ['module', 'main'],
  format: 'iife',
  target: 'es2020',
  define: {
    global: 'globalThis',
    NODE_HTTP_STATUS_CODES: JSON.stringify(STATUS_CODES),
    NODE_MAX_STRING_LENGTH: String(kStringMaxLength),
    NODE_STYLES: JSON.stringify(inspect.colors),
    NODE_SYSTEM_ERRORS: JSON.stringify([...getSystemErrorMap()]),
    // JavaScriptIsolate 没有 navigator，依赖内部的默认 locale 不从设备读取。
    'navigator.language': '"en-US"',
  },
  minify: true,
  metafile: true,
})

// 只收集实际进入运行库的依赖，不把开发工具打包到 AAR。
const packages = new Set()
for (const input of Object.keys(result.metafile.inputs)) {
  if (input.startsWith('node_modules/')) {
    const { dir } = /^(?<dir>.*node_modules\/(?:@[^/]+\/)?[^/]+)/.exec(input).groups
    packages.add(dir)
  }
}
const notices = []
for (const dir of [...packages].sort()) {
  const { name, version } = JSON.parse(await readFile(dir + '/package.json', 'utf8'))
  const license = (await readdir(dir)).find(file => /^licen[sc]e\b/i.test(file))
  if (!license) throw new Error('Missing license for ' + name)
  notices.push(name + '@' + version + '\n' + await readFile(dir + '/' + license, 'utf8'))
}
await writeFile(output + '/NOTICE.txt', notices.join('\n\n'))
