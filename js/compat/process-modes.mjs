// 这些用例分别使用显式发行信息选项和独立脚本命令。它们的运行结果不修改默认会话的反射快照。
const releaseMetadata = `
  const assert = require('node:assert/strict')
  const node = require('node:process')
  const { version, versions, release } = await import('node:process')
  assert.equal(release, node.release)
  assert.equal(version, 'v' + versions.node)
  assert.equal(release.name, 'node')
  assert.ok(release.lts.length > 0)
  const url = 'https://nodejs.org/download/release/' + version + '/node-' + version
  assert.equal(release.sourceUrl, url + '.tar.gz')
  assert.equal(release.headersUrl, url + '-headers.tar.gz')
  for (const key of ['lts', 'sourceUrl', 'headersUrl']) {
    const descriptor = Object.getOwnPropertyDescriptor(release, key)
    assert.ok(descriptor.enumerable && descriptor.configurable && !descriptor.writable)
  }
  return { version, lts: release.lts, sourceUrl: release.sourceUrl, headersUrl: release.headersUrl }
`

// 第一条警告不注册监听器，必须由 --no-warnings 阻止默认输出。第二条仍应触发 warning 事件。
const warnings = `
  const descriptor = Object.getOwnPropertyDescriptor(process, 'noProcessWarnings')
  process.emitWarning('automatic warning')
  process.nextTick(() => {
    process.once('warning', warning => {
      process.stdout.write(JSON.stringify({
        enabled: process.noProcessWarnings,
        argument: process.execArgv.includes('--no-warnings'),
        writable: descriptor?.writable,
        code: warning.code,
        message: warning.message,
      }))
    })
    process.emitWarning('observed warning', { code: 'OPTION_PROBE' })
  })
`

// 由真正的 CommonJS 主模块和它加载的子模块观察身份、缓存及加载前后状态。
const main = `
  const entry = process.mainModule
  const loading = entry.loaded
  const child = require('./process-child.cjs')
  process.nextTick(() => {
    process.stdout.write(JSON.stringify({
      direct: entry === module && entry === require.main,
      cached: require.cache[__filename] === entry,
      filename: entry.filename === __filename && process.argv[1] === __filename,
      child: child === entry && entry.children.includes(require.cache[require.resolve('./process-child.cjs')]),
      id: entry.id, loading, loaded: entry.loaded,
    }))
  })
`

function fixture(path, source) {
  return { path, base64: Buffer.from(source).toString('base64') }
}

function example(name, mode, verificationTypes, source, fixtures = []) {
  const apis = Object.keys(verificationTypes)
  return {
    id: 'behavior/' + name, category: 'behavior', filename: 'behavior/' + name + '.cjs',
    mode, source, fixtures, modules: ['node:process'], apis, verifiedApis: apis, verificationTypes,
  }
}

function command(args, expected) {
  return `
    const assert = require('node:assert/strict')
    const { spawnSync } = require('node:child_process')
    const child = spawnSync(process.execPath, ${JSON.stringify(args)}, { encoding: 'utf8', env: {} })
    if (child.error) throw child.error
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stderr, '')
    const observed = JSON.parse(child.stdout)
    assert.deepEqual(observed, ${JSON.stringify(expected)})
    return observed
  `
}

export function processModeCases() {
  return [
    example('process-node-release-metadata', 'node-release-metadata', {
      'node:process.release.lts': 'value',
      'node:process.release.sourceUrl': 'value',
      'node:process.release.headersUrl': 'value',
    }, releaseMetadata),
    example('process-script-no-warnings', 'script-command', {
      'node:process.noProcessWarnings': 'value',
      'node:process.emitWarning': 'event',
    }, command(['--no-warnings', 'process-warnings.cjs'], {
      enabled: true, argument: true, writable: false, code: 'OPTION_PROBE', message: 'observed warning',
    }), [fixture('process-warnings.cjs', warnings)]),
    example('process-commonjs-entry', 'script-command', {
      'node:process.mainModule': 'value',
    }, command(['process-main.cjs'], {
      direct: true, cached: true, filename: true, child: true, id: '.', loading: false, loaded: true,
    }), [
      fixture('process-main.cjs', main),
      fixture('process-child.cjs', 'module.exports = process.mainModule === require.main && module.parent'),
    ]),
  ]
}
