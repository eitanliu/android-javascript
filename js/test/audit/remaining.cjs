const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const baseline = require('./initial.json')

function names(groups) {
  return Object.entries(groups).flatMap(([module, keys]) => keys.map(key => module + '.' + key))
}

// 以起始名单做集合比较，新版 Node 增减导出时也不会悄悄改写本轮分母。
module.exports = function remaining(host, memory) {
  const shared = new Set(names(baseline.shared))
  const initial = new Set([...shared, ...names(baseline.hostOnly)])
  assert.equal(shared.size, 86)
  assert.equal(initial.size, 144)
  const document = fs.readFileSync(path.resolve(__dirname, '../../../docs/NODE_API_144.md'), 'utf8')
  const rows = document.split('\n').filter(line => /^\| \d+ \| `/.test(line))
  const result = {}
  let hostMissing = 0
  let memoryMissing = 0
  for (const [index, row] of rows.entries()) {
    const [, number, title, normal, volume, reason] = row.split('|').map(cell => cell.trim())
    const name = title.slice(1, -1)
    const [module, key] = name.split('.')
    assert.equal(Number(number), index + 1)
    assert.ok(initial.delete(name), 'Unknown or repeated API ' + name)
    assert.ok(reason.length > 0, 'Missing explanation ' + name)
    assert.ok(['新增', '受限', '缺少'].includes(normal), 'Unknown host status ' + name)
    assert.ok(['已有', '新增', '受限', '缺少'].includes(volume), 'Unknown memory status ' + name)
    assert.equal(volume !== '已有', shared.has(name), 'Wrong initial mode ' + name)
    assert.equal(normal !== '缺少', Object.hasOwn(host[module], key), 'Android host ' + name)
    assert.equal(volume !== '缺少', Object.hasOwn(memory[module], key), 'Android memory ' + name)
    if (normal === '缺少') hostMissing++
    if (volume === '缺少') memoryMissing++
    result[name] = { host: normal, memory: volume, reason }
  }
  assert.deepEqual([...initial], [], 'Unreviewed initial APIs')
  const totals = [
    ['默认', rows.length, hostMissing],
    ['内存卷', shared.size, memoryMissing],
  ]
  for (const [mode, total, missing] of totals) {
    const summary = '| ' + [mode, total, total - missing, missing].join(' | ') + ' |'
    assert.ok(document.includes(summary), 'Update the totals in NODE_API_144.md for ' + mode)
  }
  return { initialVersion: baseline.version, initialPlatform: baseline.platform, hostMissing, memoryMissing, entries: result }
}
