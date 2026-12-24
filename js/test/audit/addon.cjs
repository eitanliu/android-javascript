// 文件存在但加载器被禁用时，依赖可选择自己的纯脚本后备实现。
module.exports = async function checkAddon() {
  const assert = require('node:assert/strict')
  const file = require.resolve('./binding')
  assert.ok(file.endsWith('/binding.node'))
  assert.equal(file, require.resolve('./binding.node'))
  assert.throws(() => require('./missing.node'), { code: 'MODULE_NOT_FOUND' })
  assert.throws(() => require('native-package'), { code: 'ERR_DLOPEN_DISABLED' })
  for (let i = 0; i < 2; i++) {
    assert.throws(() => require('./binding'), { code: 'ERR_DLOPEN_DISABLED' })
    assert.equal(require.cache[file], undefined)
  }
  await assert.rejects(import('./binding.node'), { code: 'ERR_DLOPEN_DISABLED' })
  const fallback = () => {
    try {
      return require('./binding.node')
    } catch (error) {
      if (error.code !== 'ERR_DLOPEN_DISABLED') throw error
      return require('./fallback')
    }
  }
  assert.equal(fallback(), 42)
  return 'ok'
}
