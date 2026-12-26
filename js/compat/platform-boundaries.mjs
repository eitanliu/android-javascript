// 默认会话维持自己的平台身份，另有专用用例验证具备相应启动选项时的真实行为。
const entries = [
  ['constants', 'SIGINFO', '平台信号', 'Android 信号表没有 SIGINFO'],
  ['os', 'constants.signals.SIGINFO', '平台信号', '信号 29 在 Android 用于 SIGIO 和 SIGPOLL'],
  ['constants', 'OPENSSL_VERSION_NUMBER', '版本常量', '读取平台 TLS 实现的兼容宏'],
  ['crypto', 'constants.OPENSSL_VERSION_NUMBER', '版本常量', '同一平台的 TLS 常量入口应一致'],
  ['process', 'release.lts', '发行信息', 'Android 默认不声明 Node.js LTS 代号'],
  ['process', 'release.sourceUrl', '发行信息', 'Android 默认不关联 Node.js 源码发布包'],
  ['process', 'release.headersUrl', '发行信息', 'Android 默认不关联 Node.js 头文件发布包'],
  ['process', 'noProcessWarnings', '警告选项', '原生执行器带有 --no-warnings，Android 默认未设置该选项'],
  ['process', 'mainModule', '主模块', '原生使用 CommonJS 文件入口，Android 默认直接求值'],
]

function observe(require, moduleName, member) {
  const assert = require('node:assert/strict')
  const constants = require('node:constants')
  const process = require('node:process')
  const api = require('node:' + moduleName)
  const value = member.split('.').reduce((owner, key) => owner?.[key], api)
  if (member.endsWith('SIGINFO')) {
    const signals = require('node:os').constants.signals
    assert.equal(value, signals.SIGINFO)
    assert.equal(value, constants.SIGINFO)
    if (process.platform === 'android') {
      assert.equal(value, undefined)
      assert.equal(signals.SIGIO, 29)
      assert.equal(signals.SIGPOLL, 29)
    }
    if (value !== undefined) assert.ok(Number.isInteger(value))
    return { available: value !== undefined, signal: value ?? null }
  }
  if (member.endsWith('OPENSSL_VERSION_NUMBER')) {
    assert.equal(value, constants.OPENSSL_VERSION_NUMBER)
    assert.equal(value, require('node:crypto').constants.OPENSSL_VERSION_NUMBER)
    if (value !== undefined) assert.ok(Number.isInteger(value))
    return { available: value !== undefined, number: value ?? null }
  }
  if (member === 'mainModule') {
    if (value !== undefined) assert.equal(value.id, '.')
    return { available: value !== undefined, kind: typeof value }
  }
  if (member === 'noProcessWarnings') {
    assert.equal(value === true, process.execArgv.includes('--no-warnings'))
    return { available: value !== undefined, enabled: value === true }
  }
  if (value !== undefined) assert.equal(typeof value, 'string')
  return { available: value !== undefined, release: process.release.name }
}

export function platformBoundaryCases() {
  return entries.map(([module, member, check, platformReason]) => {
    const path = module + '.' + member
    return {
      id: 'boundary/' + path,
      filename: 'boundary/' + path + '.cjs',
      category: 'boundary',
      modules: ['node:' + module],
      apis: ['node:' + path],
      check, platformReason,
      source: 'return (' + observe.toString() + ')(require, ...' + JSON.stringify([module, member]) + ')',
    }
  })
}
