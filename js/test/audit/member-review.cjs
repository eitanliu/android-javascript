const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const previous = require('./default-initial.json')
const supplement = require('./supplement-initial.json')

// 保留每个访问路径，包括继承方法与别名。附加扫描不改变原成员清单的分母。
module.exports = function memberReview(native, host, memory) {
  const expected = new Map()
  const summary = {}
  function register(group, label, keys, count) {
    assert.equal(keys.length, count, label)
    summary[group] = { label, total: count, missing: 0 }
    for (const key of keys) {
      assert.ok(!expected.has(key), 'Repeated baseline member ' + key)
      expected.set(key, group)
    }
  }
  const members = Object.entries(previous.members).flatMap(([module, keys]) => keys.map(key => module + '.' + key))
  register('members', '原始成员', members, 178)
  // 名称存在不足以证明可调用，两个受限方法在原生和两种文件模式下都必须是函数。
  for (const method of ['getFinished', 'getPeerFinished']) {
    const key = 'TLSSocket.prototype.' + method
    for (const [mode, snapshot] of Object.entries({ native, host, memory })) {
      assert.equal(snapshot.modules.tls[key], 'function', mode + ' tls.' + key)
    }
  }
  register('functions', '函数属性', supplement.functions, 9)
  register('namespaces', '命名空间', supplement.namespaces, 39)
  function present(snapshot, group, name) {
    if (group !== 'members') return Object.hasOwn(snapshot.extra[group], name)
    const dot = name.indexOf('.')
    return Object.hasOwn(snapshot.modules[name.slice(0, dot)], name.slice(dot + 1))
  }
  const document = fs.readFileSync(path.resolve(__dirname, '../../../docs/NODE_MEMBER_REVIEW.md'), 'utf8')
  const lines = document.split('\n')
  const rows = lines.filter(line => /^\| \d+ \| `/.test(line))
  const entries = {}
  for (const [index, row] of rows.entries()) {
    const [, number, title, status, reason] = row.split('|').map(value => value.trim())
    const name = title.slice(1, -1)
    const group = expected.get(name)
    assert.equal(Number(number), index + 1)
    assert.ok(expected.delete(name), 'Unknown or repeated member ' + name)
    assert.ok(reason?.length, 'Missing explanation ' + name)
    assert.ok(['已导出', '缺少'].includes(status), 'Unknown member status ' + name)
    assert.ok(present(native, group, name), 'Not in current Node baseline ' + name)
    assert.equal(present(host, group, name), status === '已导出', 'Android host ' + name)
    assert.equal(present(memory, group, name), status === '已导出', 'Android memory ' + name)
    if (status === '缺少') summary[group].missing++
    entries[name] = { group, status, reason }
  }
  assert.deepEqual([...expected.keys()], [], 'Unreviewed members')
  for (const [group, { label, total, missing }] of Object.entries(summary)) {
    const row = lines.find(line => line.startsWith('| ' + label + ' | '))
    assert.ok(row?.endsWith('| ' + [total, total - missing, missing].join(' | ') + ' |'), 'Update totals for ' + label)
    if (group !== 'members') assert.ok(row.includes(' ' + Object.keys(native.extra[group]).length + ' 个'), label)
  }
  return { summary, entries }
}
