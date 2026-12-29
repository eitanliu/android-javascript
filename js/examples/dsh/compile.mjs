import esbuild from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

// 插件由配置动态选择。保留模块文件和包边界，让 import.meta.url 指向安装版本里的真实相对位置。
export async function compile(root, entries, hosts) {
  const options = {
    absWorkingDir: root, platform: 'node', conditions: ['node', 'module-sync'], format: 'esm',
    target: 'es2022', outdir: root + '/release', write: false, logLevel: 'silent',
  }
  const graph = await esbuild.build({
    ...options, bundle: true, metafile: true, treeShaking: true,
    stdin: { contents: entries.map(entry => 'import ' + JSON.stringify('./' + entry)).join('\n'), resolveDir: root },
  })
  const output = await esbuild.build({
    ...options, entryPoints: ['host.mjs', ...hosts], outbase: root, minifyWhitespace: true, legalComments: 'inline',
  })
  for (const file of output.outputFiles) {
    const name = file.path === root + '/release/host.js' ? root + '/release/host.mjs' : file.path
    await mkdir(dirname(name), { recursive: true })
    await writeFile(name, file.contents)
  }
  return Object.keys(graph.metafile.inputs).filter(key => key.startsWith('node_modules/'))
}
