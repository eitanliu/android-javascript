// Node 使用 --experimental-webstorage --localstorage-file=<测试文件> 执行 init 或 check。
// Android 用 source('update') 更新 Node 的文件，用 source('create') 在另一个空位置独立写入。
function fixture(require, action) {
  const assert = require('node:assert/strict')
  const store = globalThis.localStorage
  // 每个片段有 5 个 UTF-16 码元。大值占 2,621,450 字节，超过常见的 2 MiB 游标窗口。
  const large = final => (final ? '乙🐈\0字' : '甲😀\0文').repeat(262145)
  const common = [['', '空键😀'], ['同名', '']]
  const changes = final => [
    ['同名\0尾', final ? '更新\0🐈' : '旧值\0😀'],
    ['大值', large(final)],
    final ? ['新增\0🐈', '已写入'] : ['删除', '原值'],
  ]
  function verify(final) {
    const pairs = [...common, ...changes(final)]
    assert.equal(store.length, pairs.length)
    const keys = Array.from({ length: store.length }, (_, index) => store.key(index))
    assert.deepEqual(keys.sort(), pairs.map(([name]) => name).sort())
    for (const [name, expected] of pairs) {
      const actual = store.getItem(name)
      assert.equal(actual?.length, expected.length)
      assert.ok(actual === expected, 'Unexpected value for ' + JSON.stringify(name))
    }
    assert.equal(store.getItem(final ? '删除' : '新增\0🐈'), null)
  }
  if (action === 'init' || action === 'create') {
    assert.equal(store.length, 0)
    for (const [name, value] of [...common, ...changes(action === 'create')]) store.setItem(name, value)
  } else if (action === 'update') {
    verify(false)
    store.removeItem('删除')
    for (const [name, value] of changes(true)) store.setItem(name, value)
  } else assert.equal(action, 'check')
  verify(action !== 'init')
  return 'ok'
}

function source(action) {
  if (!['update', 'create'].includes(action)) throw Error('Expected update or create')
  return 'return (' + fixture.toString() + ')(require, ' + JSON.stringify(action) + ')'
}

module.exports = { source }
if (require.main === module) {
  const action = process.argv[2]
  if (!['init', 'check'].includes(action)) throw Error('Expected init or check')
  console.log(fixture(require, action))
}
