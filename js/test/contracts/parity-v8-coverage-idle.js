const assert = require('node:assert/strict')
const v8 = require('node:v8')
const namespace = await import('node:v8')

// 当前用例没有配置覆盖目录。两种模块入口都可以重复调用，不创建采集会话。
for (const name of ['takeCoverage', 'stopCoverage']) {
  const method = v8[name]
  assert.equal(method, namespace[name])
  assert.equal(method.name, name)
  assert.equal(method.length, 0)
  assert.equal(Object.hasOwn(method, 'prototype'), false)
  assert.equal(method(), undefined)
  assert.equal(v8[name](), undefined)
}
'ok'
