const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')
const options = require('./project.json')
const project = options.linked ? { preserveSymlinks: true } : {}
const stdio = pathToFileURL(require.resolve('./stdio.cjs')).href
const hook = registerHooks({
  resolve(name, context, next) {
    if (name === 'child_process' && context.parentURL?.endsWith('/esbuild/lib/main.js')) {
      return { url: stdio, shortCircuit: true }
    }
    return next(name, context)
  },
})

// 应用仅核准此入口启动安装目录内的同版程序，参数和工作目录由宿主再次核对。
process.env.ESBUILD_BINARY_PATH = '/node_modules/esbuild/bin/esbuild'
process.env.ESBUILD_WORKER_THREADS = '0'
let driver
try {
  driver = require('./lib/main.js')
} finally {
  hook.deregister()
}

let configure = value => value
exports.version = driver.version
exports.workingDirectory = options.root
exports.configureBuild = apply => { configure = apply }
exports.build = options => driver.build({
  absWorkingDir: exports.workingDirectory, ...project, legalComments: 'external', ...configure(options), write: false,
})
exports.transform = (source, options) => driver.transform(source, { legalComments: 'external', ...options })
exports.stop = driver.stop
