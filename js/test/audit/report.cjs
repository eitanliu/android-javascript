const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const snapshot = require('./snapshot.cjs')
const native = snapshot(require)
const folder = path.resolve(__dirname, '../../../build/node-audit')

function differences(actual) {
  const modules = {}
  for (const [name, baseline] of Object.entries(native)) {
    if (!actual[name]) throw new Error('Missing module ' + name)
    const keys = Object.keys(baseline)
    const missing = keys.filter(key => !(key in actual[name]))
    const types = keys.filter(key => key in actual[name] && baseline[key] !== actual[name][key])
      .map(key => key + ' (' + baseline[key] + ' → ' + actual[name][key] + ')')
    modules[name] = {
      total: keys.filter(key => !key.includes('.')).length,
      missing: missing.filter(key => !key.includes('.')),
      members: missing.filter(key => key.includes('.')),
      types,
    }
  }
  return modules
}

async function read(mode) {
  const serial = process.argv[2]
  if (serial) {
    const value = execFileSync('adb', ['-s', serial, 'exec-out', 'run-as', 'com.eitanliu.javascript.test',
      'cat', 'files/node-api-' + mode + '.json'], { encoding: 'utf8' })
    return JSON.parse(value)
  }
  const run = await require('../sandbox.cjs')({}, {}, { memoryFileSystem: mode === 'memory' })
  try {
    return JSON.parse(await run('(' + snapshot + ')(require)'))
  } finally {
    run.close()
  }
}

async function report() {
  const normal = differences(await read('host'))
  const memory = differences(await read('memory'))
  const scope = process.argv[2] ? 'android' : 'vm'
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, scope + '.json'), JSON.stringify({
    version: process.version, platform: process.platform, modules: normal, memoryFs: memory.fs,
  }, null, 2))
  for (const [name, entry] of [...Object.entries(normal), ['fs (memory)', memory.fs]]) {
    console.log(name, 'exports', entry.total, 'missing', entry.missing.length,
      'nested missing', entry.members.length, 'type differences', entry.types.length)
  }
}

report().catch(error => {
  console.error(error)
  process.exitCode = 1
})
