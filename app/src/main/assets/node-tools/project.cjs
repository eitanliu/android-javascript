const esbuild = require('esbuild')
const path = require('node:path')

// 编辑器用 stdin 保留草稿，文件入口直接读工作区。产物只交给下一次系统会话，不覆盖项目的 dist。
exports.compile = async ({ entry, code, demo }) => {
  const root = esbuild.workingDirectory
  const name = entry ? entry.replace(/\.[^./]+$/, '') : 'editor'
  const options = {
    bundle: true,
    platform: 'node',
    target: 'es2022',
    format: entry && /\.c[jt]s$/.test(entry) ? 'cjs' : 'esm',
    treeShaking: !!entry,
    metafile: true,
    logLevel: 'silent',
    outfile: path.join(root, '.node-output', name + '.js'),
  }
  if (entry) options.entryPoints = ['./' + entry]
  else {
    options.stdin = { contents: code, sourcefile: 'editor.ts', resolveDir: root, loader: 'ts' }
    if (demo) options.external = ['math-demo']
  }
  let build = await esbuild.build(options)
  const output = Object.values(build.metafile.outputs).find(item => item.entryPoint != null)
  // 普通 .js 和 .ts 由包类型和源码语法决定模块格式。保留 CommonJS 的 require 和文件上下文。
  if (entry && /\.[jt]sx?$/.test(entry) && build.metafile.inputs[output.entryPoint]?.format !== 'esm') {
    options.format = 'cjs'
    build = await esbuild.build(options)
  }
  const main = build.outputFiles.find(file => file.path === options.outfile)
  if (!main) throw Error('Missing esbuild output')
  const target = options.format === 'esm' ? name + '.mjs' : entry.endsWith('.js') ? entry : name + '.cjs'
  return { target, code: main.text, script: !entry && !output.exports.length }
}
