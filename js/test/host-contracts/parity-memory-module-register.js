const assert = require('node:assert/strict')
const fs = require('node:fs')
const { register } = require('node:module')
const { pathToFileURL } = require('node:url')
const root = fs.realpathSync(fs.mkdtempSync('module-loader-'))
const file = name => root + '/' + name
try {
  fs.writeFileSync(file('prefix.mjs'), 'export const prefix = "alias:"')
  fs.writeFileSync(file('hook.mjs'), `
    import { prefix } from './prefix.mjs'
    let base
    export async function initialize(data) {
      base = data.base
    }
    export async function resolve(name, context, next) {
      if (name.startsWith(prefix)) return next(new URL(name.slice(prefix.length), base).href, context)
      return next(name, context)
    }
    export async function load(url, context, next) {
      const result = await next(url, context)
      if (!url.endsWith('/number.mjs')) return result
      const source = new TextDecoder().decode(result.source)
      return { ...result, source: source.replace('21', '42') }
    }
  `)
  fs.writeFileSync(file('number.mjs'), 'export default 21')
  const parentURL = pathToFileURL(file('entry.mjs'))
  register('./hook.mjs', parentURL, { data: { base: parentURL.href } })
  assert.equal((await import('alias:number.mjs')).default, 42)
  assert.equal(fs.readFileSync(file('number.mjs'), 'utf8'), 'export default 21')
  await assert.rejects(import('alias:absent.mjs'), { code: 'ERR_MODULE_NOT_FOUND' })

  // 后续注册从明确的目录 URL 查找该目录自己的 npm 包，只加载本用例刚写入的项目文件。
  const pkg = file('plugins/node_modules/local-loader')
  fs.mkdirSync(pkg, { recursive: true })
  fs.writeFileSync(pkg + '/package.json', JSON.stringify({ name: 'local-loader', exports: './entry.mjs' }))
  fs.writeFileSync(pkg + '/entry.mjs', `
    export function resolve(name, context, next) {
      return next(name === 'fixture:path' ? 'node:path' : name, context)
    }
  `)
  register('local-loader', { parentURL: new URL('./plugins/', parentURL) })
  assert.equal((await import('fixture:path')).basename('/fixture/item'), 'item')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
'ok'
