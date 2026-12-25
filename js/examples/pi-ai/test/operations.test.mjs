import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recordOperation } from './record.mjs'

for (const name of ['openai', 'anthropic']) {
  // 校验两个 SDK 的文件内容、普通与分段上传、分页游标、二进制下载和缺失资源处理。
  test('fileOperations ' + name, { timeout: 15000 }, async () => {
    const { result, requests } = await recordOperation(name)
    const type = 'application/octet-stream'
    const hex = '00ff0d0ae99984e4bbb6e58685e5aeb9'
    const ids = ['file_1', 'file_2']
    assert.deepEqual(result, {
      uploaded: ids,
      ids, missing: 404, range: [206, 'ff0d0a'],
      file: ['附件 01.bin', name === 'openai' ? type : '', 16],
      download: [type, hex],
    })
    assert.deepEqual(requests.map(req => req.method), ['POST', 'GET', 'POST', 'GET', 'GET', 'GET'])
    assert.ok(requests.every(req => req.authorized && req.path.startsWith('/v1/files')))
    assert.deepEqual(requests[0].file, ['附件 01.bin', type, hex])
    assert.deepEqual(requests[2].file, ['stream.bin', type, hex])
    if (name === 'openai') assert.equal(requests[2].first, true)
    assert.equal(requests[0].purpose, name === 'openai' ? 'user_data' : null)
    assert.equal(requests[4].query[name === 'openai' ? 'after' : 'page'], 'file_1')
    assert.equal(requests[5].path, '/v1/files/absent')
  })
}

// 首次限流后重试，乱序答案按名称配对。缺少答案仍统计用量，预先取消不再发请求。
test('classifierRetryAndUsage', { timeout: 15000 }, async () => {
  const { result, requests } = await recordOperation('classify')
  assert.equal(requests.length, 3)
  assert.ok(requests.every(req => req.authorized && req.path === '/v1/decisions'))
  assert.deepEqual(requests[0].input, requests[1].input)
  assert.deepEqual(requests[0].input.questions.map(value => value.type), ['choice', 'score', 'predicate'])
  assert.deepEqual(JSON.parse(requests[0].input.input), { title: '文件上传完成', files: 2 })
  assert.deepEqual(result.statuses, [429, 200, 200])
  assert.equal(result.stop, 'stop')
  assert.deepEqual(result.answers, {
    action: { type: 'choice', choice: 'write', probabilities: { read: 0.2, write: 0.8 }, confidence: 0.8 },
    progress: { type: 'score', score: 2, confidence: 0.85 },
    done: { type: 'bool', probability: 0.9 },
  })
  assert.deepEqual(result.usage, [10, 4, 6, 2, 22])
  assert.deepEqual(result.malformed, ['error', {}, result.usage])
  assert.equal(result.cancelled, 'aborted')
})
