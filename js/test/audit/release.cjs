// 仅核对公开的目标版本与发行字段。设备侧还检查平台归属和诊断报告，不采集环境或其他进程数据。
module.exports = function readRelease(android = false) {
  const assert = require('node:assert/strict')
  const api = require('node:process')
  const { version, versions, release } = api
  assert.equal(api, process)
  function checkFields(target, fields) {
    for (const key of fields) {
      const descriptor = Object.getOwnPropertyDescriptor(target, key)
      assert.equal(descriptor.enumerable, true, key)
      assert.equal(descriptor.configurable, true, key)
      assert.equal(descriptor.writable, false, key)
    }
  }
  checkFields(api, ['version', 'versions', 'release'])
  checkFields(release, Object.keys(release))
  if (version) {
    assert.equal(version, 'v' + versions.node)
    checkFields(versions, ['node'])
  }
  if (android) {
    assert.equal(api.platform, 'android')
    assert.equal(require('node:os').platform(), 'android')
    assert.equal(api.execPath, '/android-javascript')
    assert.deepStrictEqual(Object.keys(versions), version ? ['node'] : [])
    const { header } = api.report.getReport()
    assert.equal(header.nodejsVersion, version || undefined)
    assert.deepStrictEqual(header.componentVersions, versions)
    assert.deepStrictEqual(header.release, release)
    return { version, versions, release }
  }
  const fields = ['name', 'lts', 'sourceUrl', 'headersUrl'].filter(key => Object.hasOwn(release, key))
  return { version, versions: { node: versions.node }, release: Object.fromEntries(fields.map(key => [key, release[key]])) }
}
