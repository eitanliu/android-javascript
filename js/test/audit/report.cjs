const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const snapshot = require('./snapshot.cjs')
const supplement = require('./supplement.cjs')
const histograms = require('./histograms.cjs')
const exchange = require('./key-exchange.cjs')
const remaining = require('./remaining.cjs')
const memberReview = require('./member-review.cjs')
const followup = require('./followup.cjs')
const readRelease = require('./release.cjs')
const assert = require('node:assert/strict')
const { importHistogram } = require('node:perf_hooks')
const native = snapshot(require)
const extra = supplement(require, Object.keys(native))
const folder = path.resolve(__dirname, '../../../build/node-audit')

function differences(actual) {
  const modules = {}
  for (const [name, baseline] of Object.entries(native)) {
    if (!actual[name]) throw new Error('Missing module ' + name)
    const keys = Object.keys(baseline)
    const missing = keys.filter(key => !(key in actual[name]))
    const changed = keys.filter(key => key in actual[name] && baseline[key] !== actual[name][key])
    const numbers = changed.filter(key => baseline[key].startsWith('number:') && actual[name][key].startsWith('number:'))
    const types = changed.filter(key => !numbers.includes(key))
      .map(key => key + ' (' + baseline[key] + ' → ' + actual[name][key] + ')')
    modules[name] = {
      total: keys.filter(key => !key.includes('.')).length,
      missing: missing.filter(key => !key.includes('.')),
      members: missing.filter(key => key.includes('.')),
      types,
      values: numbers.map(key => key + ' (' + baseline[key].slice(7) + ' → ' + actual[name][key].slice(7) + ')'),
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
  const run = await require('../sandbox.cjs')({}, {}, {
    memoryFileSystem: mode.startsWith('memory'),
    useNodeReleaseMetadata: mode.includes('-release'),
  })
  try {
    if (mode.endsWith('-release')) return JSON.parse(await run('(' + readRelease + ')(true)'))
    if (mode.endsWith('-extra')) {
      return JSON.parse(await run('(' + supplement + ')(require,' + JSON.stringify(Object.keys(native)) + ')'))
    }
    if (mode === 'key-exchange') {
      const input = await exchange(require)
      return JSON.parse(await run('(' + exchange + ')(require,' + JSON.stringify(input) + ')'))
    }
    const script = mode === 'histograms' ? histograms : snapshot
    return JSON.parse(await run('(' + script + ')(require)'))
  } finally {
    run.close()
  }
}

function extraDifferences(current) {
  const result = {}
  for (const [group, baseline] of Object.entries(extra)) {
    const keys = Object.keys(baseline).sort()
    const table = current[group]
    result[group] = {
      total: keys.length,
      missing: keys.filter(key => !Object.hasOwn(table, key)),
      types: keys.filter(key => Object.hasOwn(table, key) && baseline[key] !== table[key])
        .map(key => key + ' (' + baseline[key] + ' → ' + table[key] + ')'),
    }
  }
  return result
}

// 起始清单之外的回归也必须有说明，不能只核对曾经缺少的路径。
function verifyCoverage(mode, modules, supplemental, top, members) {
  const unexplained = []
  for (const [module, data] of Object.entries(modules)) {
    for (const key of data.missing) {
      const name = module + '.' + key
      if (!Object.hasOwn(top.entries, name)) unexplained.push(name)
    }
    for (const key of data.members) {
      const name = module + '.' + key
      if (!Object.hasOwn(members.entries, name)) unexplained.push(name)
    }
  }
  for (const data of Object.values(supplemental)) {
    for (const name of data.missing) if (!Object.hasOwn(members.entries, name)) unexplained.push(name)
  }
  assert.deepEqual(unexplained, [], 'Undocumented missing APIs in ' + mode)
}

async function report() {
  const info = process.argv[2] ? await read('info') : null
  const unpack = data => importHistogram(Buffer.from(data, 'base64')).toJSON()
  assert.deepEqual((await read('histograms')).map(unpack), histograms(require).map(unpack))
  await exchange(require, await read('key-exchange'))
  const hostSnapshot = await read('host')
  const memorySnapshot = await read('memory')
  const normal = differences(hostSnapshot)
  const memory = differences(memorySnapshot)
  const hostFields = await read('host-extra')
  const memoryFields = await read('memory-extra')
  const hostExtra = extraDifferences(hostFields)
  const memoryExtra = extraDifferences(memoryFields)
  const target = readRelease()
  const release = { target }
  for (const [mode, baseline] of [['host', hostFields], ['memory', memoryFields]]) {
    assert.deepEqual(await read(mode + '-release'), target, 'Node release metadata differs in ' + mode)
    const enabled = await read(mode + '-release-extra')
    const namespaces = { ...baseline.namespaces }
    for (const [name, value] of Object.entries(target.release)) namespaces['process.release.' + name] = typeof value
    assert.deepEqual(enabled, { functions: baseline.functions, namespaces }, 'Unexpected release API change in ' + mode)
    release[mode] = extraDifferences(enabled).namespaces
  }
  const scope = process.argv[2] ? 'android' : 'vm'
  fs.mkdirSync(folder, { recursive: true })
  const report = {
    version: process.version, platform: process.platform, device: info,
    modules: normal, memoryFs: memory.fs, memoryProcess: memory.process,
    supplement: { host: hostExtra, memory: memoryExtra },
    release,
  }
  if (info) {
    // 桌面基线可能没有 Android 上可用的名称。按设备实际值核对两种模式及相应的命名空间。
    const aliases = { SIGIOT: 'SIGABRT', SIGPOLL: 'SIGIO', SIGUNUSED: 'SIGSYS' }
    report.signalAliases = {}
    for (const [alias, name] of Object.entries(aliases)) {
      const value = hostSnapshot.constants[name]
      assert.match(value, /^number:\d+$/)
      for (const [modules, fields] of [[hostSnapshot, hostFields], [memorySnapshot, memoryFields]]) {
        assert.equal(modules.constants[alias], value, alias)
        assert.equal(modules.constants[name], value, name)
        assert.equal(fields.namespaces['os.constants.signals.' + alias], 'number', alias)
      }
      report.signalAliases[alias] = { name, number: Number(value.slice(7)) }
    }
    const review = remaining(hostSnapshot, memorySnapshot)
    const members = memberReview(
      { modules: native, extra },
      { modules: hostSnapshot, extra: hostFields },
      { modules: memorySnapshot, extra: memoryFields },
    )
    verifyCoverage('host', normal, hostExtra, review, members)
    verifyCoverage('memory', memory, memoryExtra, review, members)
    const current = followup(review, members, release)
    fs.writeFileSync(path.join(folder, 'followup.json'), JSON.stringify(current.data, null, 2) + '\n')
    fs.writeFileSync(path.join(folder, 'followup.md'), current.text)
    fs.writeFileSync(path.join(folder, 'remaining.json'), JSON.stringify(review, null, 2) + '\n')
    fs.writeFileSync(path.join(folder, 'members.json'), JSON.stringify(members, null, 2) + '\n')
    console.log('Initial API review', Object.keys(review.entries).length, 'host missing', review.hostMissing,
      'memory missing', review.memoryMissing)
    console.log('Member review', Object.keys(members.entries).length)
  }
  fs.writeFileSync(path.join(folder, scope + '.json'), JSON.stringify(report, null, 2))
  const rows = [...Object.entries(normal), ['fs (memory)', memory.fs], ['process (memory)', memory.process]]
  const sum = (all, key) => Object.values(all).reduce((n, item) => n + (item[key].length ?? item[key]), 0)
  const lines = [
    '# Node.js 公开 API 差异清单', '',
    '基线为 Node.js ' + process.version + '（' + process.platform + '），对照端为' +
      (info ? ' Android API ' + info.sdk + '、系统 WebView ' + info.webView + ' 提供的 JavaScriptEngine' : '本机隔离环境') + '。',
    '',
    '29 个模块共 ' + sum(normal, 'total') + ' 个顶层名称，默认模式未导出 ' + sum(normal, 'missing') +
      ' 个，内存卷模式未导出 ' + sum(memory, 'missing') + ' 个。两种模式独立统计，不将结果合并为覆盖率。',
    '',
    '初始默认模式的 144 项和内存卷的 86 项见[顶层复核](NODE_API_144.md)。成员路径、函数附加属性、子命名空间及平台差异的原因见[成员复核](NODE_MEMBER_REVIEW.md)。本轮缺项和受限项的验证入口见[剩余接口复核](NODE_FOLLOWUP.md)。',
    '',
    '默认模式剩余 ' + sum(normal, 'members') + ' 个成员缺项、' + sum(normal, 'types') + ' 个描述符差异和 ' +
      sum(normal, 'values') + ' 个数值差异。内存卷模式分别为 ' + sum(memory, 'members') + '、' +
      sum(memory, 'types') + '、' + sum(memory, 'values') + ' 个。补充扫描另列在文末。',
    '',
    '统计字符串属性名，排除下划线开头的内部名称、函数自身元数据和 Symbol。顶层按自有属性比较，成员包含构造器、原型链、部分子命名空间和解码器实例。成员按完整路径计数，同一个继承方法可出现多次。部分实例字段在构造后才存在，不能据此断言调用一定失败。',
    '',
    'TLS 的 `getFinished` 与 `getPeerFinished` 计入已导出成员。未握手返回 `undefined`，销毁后返回 `null`。握手完成后系统不公开验证数据，调用抛出 `ENOTSUP`，详见[回环对照](../js/compat/tls-finished.mjs)。',
    '',
    '箭头左侧是 Node.js，右侧是对照端。getter 与字段的差异不一定影响调用。数值只比较两端公开的顶层数字常量，操作系统常量可能因平台而异。行为验证另见测试记录。',
    '',
    '| 模块 | 顶层数 | 缺少 | 缺少的成员 | 描述符差异 | 数值差异 |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  ]
  for (const [name, entry] of rows) {
    lines.push('| ' + [name, entry.total, entry.missing.length, entry.members.length, entry.types.length, entry.values.length].join(' | ') + ' |')
    console.log(name, 'exports', entry.total, 'missing', entry.missing.length,
      'nested missing', entry.members.length, 'type differences', entry.types.length)
  }
  for (const [name, entry] of rows) {
    lines.push('', '## ' + name, '')
    if (![entry.missing, entry.members, entry.types, entry.values].some(items => items.length)) {
      lines.push('本次扫描范围内未见名称或描述符差异。')
    }
    for (const [field, title] of [['missing', '缺少的顶层名称'], ['members', '缺少的成员'],
      ['types', '描述符差异'], ['values', '数值差异']]) {
      if (!entry[field].length) continue
      const byGroup = new Map()
      for (const item of entry[field]) {
        const group = item.includes('.') ? item.slice(0, item.lastIndexOf('.') + 1) : ''
        if (!byGroup.has(group)) byGroup.set(group, [])
        byGroup.get(group).push(item.slice(group.length))
      }
      const related = new Map()
      for (const [group, items] of byGroup) {
        const text = items.map(item => '`' + item + '`').join('、')
        if (!related.has(text)) related.set(text, [])
        related.get(text).push(group ? group.slice(0, -1) : '顶层')
      }
      for (const [text, groups] of related) {
        const qualifier = groups.length === 1 && groups[0] === '顶层' ? '' : '（' + groups.join('、') + '）'
        lines.push('- ' + title + qualifier + ' ' + text)
      }
    }
  }
  lines.push('', '## 补充扫描', '',
    '单独对比 29 个模块中普通函数的自有属性，以及 19 个指定命名空间的直接成员和 WebCrypto 方法。此表不并入上面的顶层与构造器基线。数值和行为另行验证。')
  for (const [mode, entries] of [['默认', hostExtra], ['内存卷', memoryExtra]]) {
    for (const [name, group] of [['普通函数属性', entries.functions], ['命名空间成员', entries.namespaces]]) {
      lines.push('', '### ' + mode + '模式的' + name, '',
        '共 ' + group.total + ' 个名称，缺少 ' + group.missing.length + ' 个，描述符差异 ' + group.types.length + ' 个。')
      for (const [field, items] of [['缺少', group.missing], ['描述符差异', group.types]]) {
        if (items.length) lines.push('', '- ' + field + ' ' + items.map(item => '`' + item + '`').join('、'))
      }
    }
  }
  if (info) {
    const pairs = Object.entries(report.signalAliases).map(([alias, { name, number }]) =>
      '`' + alias + '` 与 `' + name + '` 共用编号 ' + number)
    lines.push('', '## Android 信号别名', '',
      '两种文件模式均实测 ' + pairs.join('，') + '。平台独有的别名不计入桌面基线，也不抵消 SIGINFO 缺项。')
  }
  lines.push('', '## 可选 Node.js 发行信息', '',
    '使用 `SessionOptions(useNodeReleaseMetadata = true)` 后，已分别核对构建时 Node.js ' + target.version +
    ' 的版本字段、发行信息和诊断报告。下列结果只统计启用选项的会话，默认统计保持 Android 身份。', '',
    '发行字段为 ' + Object.keys(target.release).map(name => '`process.release.' + name + '`').join('、') + '。', '')
  for (const [key, label] of [['host', '默认文件'], ['memory', '内存卷']]) {
    const { total, missing, types } = release[key]
    const absent = missing.length ? '缺少 ' + missing.map(name => '`' + name + '`').join('、') : '无缺项'
    lines.push('- ' + label + '模式共核对 ' + total + ' 个命名空间成员，' + absent + '，描述符差异 ' + types.length + ' 个。')
  }
  fs.writeFileSync(path.join(folder, scope + '.md'), lines.join('\n') + '\n')
}

report().catch(error => {
  console.error(error)
  process.exitCode = 1
})
