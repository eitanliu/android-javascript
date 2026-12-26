import { parse } from 'acorn'
import path from 'path-browserify'
import { canonical } from './resolver'
import { typeScriptFile, typeScriptLoader } from './module-types'

const textFile = /\.(?:[cm]?[jt]s|json)$/

// 只收集字面量依赖。类型导入不会在运行时加载，语法错误由实际测试文件的加载器报告。
export function* staticImports(file, source) {
  let program
  try {
    const input = typeScriptFile(file) ? typeScriptLoader()(file, source) : source
    program = parse(input, { ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true })
  } catch {
    return
  }
  const nodes = [program]
  while (nodes.length) {
    const node = nodes.pop()
    const call = node.type === 'CallExpression' && (node.callee.name === 'require' ||
      node.callee.object?.name === 'module' && node.callee.property?.name === 'require' && !node.callee.computed)
    const target = call ? node.arguments[0] : node.source
    const specifier = target?.type === 'TemplateLiteral' && !target.expressions.length
      ? target.quasis[0].value.cooked : target?.value
    if (typeof specifier === 'string') yield { specifier, mode: call ? 'require' : 'import' }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) nodes.push(item)
      } else if (child?.type) nodes.push(child)
    }
  }
}

// 仅检查候选文件自身和逐级父目录。链接、设备与目录都不能作为源码读取。
function hostFiles(cwd, lstat, signal) {
  const directories = new Set(['/'])
  async function regular(file) {
    if (!textFile.test(file) || !file.startsWith(cwd === '/' ? '/' : cwd + '/')) return false
    try {
      let current = ''
      for (const part of file.slice(1).split('/')) {
        current += '/' + part
        if (directories.has(current)) continue
        signal?.throwIfAborted()
        const stat = await lstat(current)
        if (stat.isSymbolicLink()) return false
        if (current === file) return stat.isFile()
        if (!stat.isDirectory()) return false
        directories.add(current)
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)) throw error
    }
    return false
  }
  async function resolve(dir, name, exact) {
    if (!/^\.{1,2}\//.test(name) || /[\0\\]/.test(name)) return
    let base
    try {
      base = canonical(dir + '/' + name)
    } catch {
      return
    }
    if (exact || path.extname(base)) return await regular(base) ? base : undefined
    for (const suffix of ['.js', '.json', '.cjs', '.mjs', '/index.js', '/index.json', '/index.cjs', '/index.mjs']) {
      const file = base === '/' ? suffix : base + suffix
      if (await regular(file)) return file
    }
  }
  return { regular, resolve }
}

// 每个文件独立准备快照。键以虚拟项目根为基准，子会话不继承父会话的文件访问能力。
export function testSources(files, fs, memory, host, lookup) {
  const { readFile, lstat } = fs.promises
  return async (file, cwd, signal) => {
    const sources = Object.create(null)
    file = canonical(file)
    const disk = !memory && host ? hostFiles(canonical(cwd), lstat, signal) : undefined
    if (disk && !await disk.regular(file)) {
      throw Object.assign(new Error('Test entry is not a regular file in the working directory'), { code: 'EACCES', path: file })
    }
    const pending = new Set([file])
    const manifests = new Set()
    for (const target of pending) {
      signal?.throwIfAborted()
      if (!textFile.test(target)) continue
      const source = disk ? (await readFile(target, 'utf8')).replace(/^\uFEFF/, '') : files.get(target)
      if (typeof source !== 'string') continue
      sources[target.slice(1)] = source
      const dir = path.dirname(target)
      if (!disk) {
        // 保留当前包和父级入口的 type、main、imports 与条件 exports，不遍历 node_modules。
        for (let parent = dir; !manifests.has(parent); parent = path.dirname(parent)) {
          manifests.add(parent)
          const manifest = path.join(parent, 'package.json')
          if (files.has(manifest)) pending.add(manifest)
        }
      }
      if (target.endsWith('.json')) continue
      for (const { specifier, mode } of staticImports(target, source)) {
        signal?.throwIfAborted()
        let dependency
        if (disk) {
          dependency = await disk.resolve(dir, specifier, mode === 'import' && typeScriptFile(target))
        } else {
          try {
            dependency = lookup(specifier, dir, mode, target, false)
          } catch {
            // 条件分支中的可选包可能没有安装，交给子会话的实际调用处理。
            continue
          }
        }
        if (dependency?.startsWith('/') && textFile.test(dependency)) pending.add(dependency)
      }
    }
    return sources
  }
}
