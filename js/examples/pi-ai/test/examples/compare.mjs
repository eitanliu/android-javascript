import assert from 'node:assert/strict'
import { applyImmutable } from '@earendil-works/chord/delta'

// 订阅可合并相邻帧。应用每一批操作后核对完整的最终视图，状态模式则逐帧收集追加的条目。
function readTranscript(key, output) {
  const frames = output.stdout.trim().split('\n').map(line => JSON.parse(line))
  const states = []
  let view
  if (key.includes('-ops-')) {
    view = frames.shift().view
    assert.deepEqual(view.entries, [])
    for (const { ops } of frames) {
      view = applyImmutable(view, ops)
      states.push(view.docs['pi.live'])
    }
    assert.match(view.docs['pi.provider'].sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    delete view.docs['pi.provider'].sessionId
  } else {
    view = { entries: frames.flatMap(frame => frame.entries ?? []) }
    for (const frame of frames) states.push(frame.live)
  }
  assert.ok(states.some(state => state.run))
  assert.deepEqual(states.at(-1), {})
  assert.deepEqual(view.entries.map(entry => entry.kind), ['pi.user', 'pi.system', 'pi.assistant', 'pi.tool-result', 'pi.assistant'])
  const result = view.entries[3].model[0]
  assert.equal(result.isError, false)
  assert.equal(result.content[0].text, 'tmp\n')
  output.stdout = view
  const storage = key.split('-').at(-1)
  if (storage === 'memory') assert.deepEqual(output.errors, [])
  else {
    const [[line]] = output.errors
    assert.ok(line.startsWith(storage + ' storage: /') && line.includes('/pi-durable-json-'))
    output.errors = [[storage]]
  }
}

function partials(log) {
  const outputs = log.filter(row => row[0] === 'view output now:').map(row => JSON.parse(row[1]))
  const answers = log.filter(row => row[0] === 'view answer now:').map(row => JSON.parse(row[1]))
  assert.equal(log[1][1], 'running')
  outputs.unshift(JSON.parse(log[1][2]))
  assert.ok(outputs.length > 1 && answers.length > 0)
  const full = 'Counted to ten, and this answer streams slowly.'
  for (const list of [outputs, answers]) {
    for (let i = 1; i < list.length; i++) assert.ok(list[i].startsWith(list[i - 1]))
  }
  assert.equal(outputs.at(-1), '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n')
  assert.ok(full.startsWith(answers.at(-1)))
  return [log[0], log.at(-1)]
}

export function comparable(key, original) {
  if (original.failure) throw Error(original.failure)
  const output = structuredClone(original)
  const { log } = output
  const id = key.slice(0, 2)
  if (id === '15') {
    assert.equal(output.stdout, 'answer: A winter sky, a quiet lake.\n')
    assert.equal(output.requests.length, 1)
  }
  if (id === '16') {
    assert.match(log[0][0], /^cat \/tmp\/1gb\.txt took \d+ ms$/)
    assert.match(log.at(-1)[1], /\/pi-durable-example-\w+$/)
    assert.equal(log.find(([name]) => name === 'pi.tool-result bash:')[1], JSON.stringify('hello durable\n'))
    log[0][0] = 'timed'
    log.at(-1)[1] = '<storage>'
  }
  if (['16', '17', '18', '25', '29'].includes(id)) {
    // 没有 /bin/bash 的系统会先执行 which bash。保留原始记录，单独核对查找命令及退出状态。
    output.children = output.children.filter(child => {
      if (!child.lookup) return true
      assert.deepEqual(child, { spawned: true, lookup: ['bash'], code: 1, signal: null })
      return false
    })
    const codes = { 16: [0, 1], 17: [0], 18: [0], 25: [0, 0], 29: [0, 0] }[id]
    assert.deepEqual(output.children, codes.map(code => ({ spawned: true, code, signal: null })))
  }
  if (id === '18') readTranscript(key, output)
  if (id === '20') output.log = partials(log)
  if (id === '25') {
    assert.match(log[0][1], /\/pi-durable-agent-\w+$/)
    assert.equal(log[1][1], log[0][1] + '/app')
    log[0][1] = '<workspace>'
    log[1][1] = '<workspace>/app'
  }
  if (id === '40') {
    const [, wake, , hours] = log.find(row => row[0] === 'wake while parked:')
    assert.equal(hours, 2)
    assert.ok(Number.isSafeInteger(wake.at))
    delete wake.at
  }
  // 仅归一化独立运行产生的时钟读数和随机标识。同一个工具调用下的子键必须保持关联。
  const identifiers = new Map()
  return JSON.parse(JSON.stringify(output, (name, value) => {
    if (name === 'timestamp' || name === 'durationMs') {
      assert.ok(Number.isFinite(value) && value >= 0)
      return '<time>'
    }
    if (typeof value !== 'string') return value
    return value.replace(/\b(?:tool|faux):\d+:[a-z0-9]+/g, match => {
      if (!identifiers.has(match)) identifiers.set(match, match.split(':')[0] + '-' + identifiers.size)
      return identifiers.get(match)
    })
  }))
}
