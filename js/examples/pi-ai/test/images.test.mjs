import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recordImages } from './record.mjs'

// 只执行一次真实 SDK 回环交换，独立检查每一种协议的请求字段和返回块。
test('generateAndReadImages', { timeout: 20000 }, async () => {
  const { requests, result } = await recordImages()
  assert.equal(requests.length, 26)
  assert.ok(requests.every(request => request.authorized))
  assert.equal(requests.filter(request => request.method === 'POST').length, 25)
  assert.deepEqual(result.generated.map(item => item.api), ['openrouter-images', 'openrouter-chat-images', 'pi-image'])
  for (const [index, api] of result.generated.entries()) {
    const route = ['images', 'chat/completions', 'image'][index]
    const group = requests.slice(4 * index, 4 * index + 4)
    assert.deepEqual(group.map(item => item.path), ['v1', 'v1', 'invalid', 'limited'].map(base => '/' + base + '/' + route))
    for (const call of [api.first, api.reference]) {
      assert.equal(call.stop, 'stop')
      assert.deepEqual(call.blocks, [...(index ? ['两张图'] : []), 'image/png', 'image/jpeg'])
      assert.deepEqual(call.usage, [7, 8, 3, 2, 1, 7, 20])
    }
    assert.equal(api.invalid.stop, 'error')
    assert.deepEqual(api.invalid.blocks, [])
    assert.match(api.invalid.error, [/without a media type/, /content_filter/, /invalid image block/][index])
    assert.equal(api.limited.stop, 'error')
    assert.match(api.limited.error, /429/)
    assert.equal(api.aborted, 'aborted')
  }
  assert.equal(requests[0].input.input_references, undefined)
  assert.equal(requests[0].input.response_format, 'b64_json')
  assert.equal(requests[0].input.resolution, '1K')
  assert.deepEqual(requests[4].input.modalities, ['image', 'text'])
  assert.deepEqual(requests[4].input.image_config, { aspect_ratio: '1:1', image_size: '1K' })
  assert.deepEqual(requests[8].input.options, { aspectRatio: '1:1', size: '1K' })
  const urls = ['png-url', 'jpeg-url']
  const files = ['circle.png', 'square.jpg']
  assert.deepEqual(requests[1].input.input_references.map(ref => ref.image_url.url), urls)
  assert.deepEqual(requests[5].input.messages[0].content.slice(1).map(part => part.image_url.url), urls)
  assert.deepEqual(requests[9].input.context.input.slice(1).map(part => part.data), files)
  assert.deepEqual(requests[12].input.input[0].content.slice(1).map(part => part.image_url), urls)
  assert.deepEqual(requests[13].input.messages[0].content.slice(1).map(part => part.image_url.url), urls)
  assert.deepEqual(requests[14].input.messages[0].content.slice(1).map(part => part.source.data), files)
  assert.deepEqual(requests[15].input.input[0].content.slice(1).map(part => part.image_url), urls)
  assert.deepEqual(result.chat.map(item => item.api), ['openai-responses', 'openai-completions', 'anthropic-messages'])
  for (const reply of result.chat) {
    assert.equal(reply.stop, 'stop')
    assert.deepEqual(reply.deltas, ['红色圆形', '、蓝色方形'])
    assert.equal(reply.total, 8)
  }
  assert.deepEqual(result.classification, { stop: 'stop', match: 0.98, total: 18, unsupported: 'error' })
  assert.equal(requests[16].input.input_references[0].image_url.url, 'gradient-url')
  assert.ok(result.largeBytes > 1024 * 1024)
  assert.equal(result.tools.length, 6)
  for (const [index, reply] of result.tools.entries()) {
    assert.equal(reply.stop, 'stop')
    assert.equal(reply.isError, index % 2 === 1)
    assert.equal(reply.text, '红色圆形、蓝色方形')
    const input = requests[17 + index].input
    if (reply.api === 'openai-responses') {
      const output = input.input.at(-1)
      assert.equal(output.call_id, 'call_picture')
      assert.deepEqual(output.output.slice(1).map(part => part.image_url), urls)
    } else if (reply.api === 'openai-completions') {
      assert.equal(input.messages.at(-2).tool_call_id, 'call_picture')
      assert.deepEqual(input.messages.at(-1).content.slice(1).map(part => part.image_url.url), urls)
    } else {
      const content = input.messages.at(-1).content
      assert.equal(content[0].is_error, reply.isError)
      const images = reply.isError ? content.slice(2) : content[0].content.slice(1)
      assert.deepEqual(images.map(part => part.source.data), files)
    }
  }
  assert.deepEqual(result.interrupted, ['aborted', 0])
  assert.equal(requests[23].disconnected, true)
  assert.deepEqual(requests[24], { method: 'GET', path: '/download/circle.png', authorized: true })
  assert.deepEqual(result.download, [200, 'image/png;name="circle, one.png"', 3870])
  assert.deepEqual(requests[25].input.options, { aspectRatio: '16:9', sessionId: 'preview', metadata: { purpose: 'roundtrip' } })
  assert.deepEqual(result.rendered, {
    id: 'preview', type: 'image/png', signature: '89504e470d0a1a0a', width: 384, height: 216,
  })
  const invalid = [/requires a text prompt/, /does not support image input/, /is not an image model/]
  assert.equal(result.rejected.length, invalid.length)
  for (const [index, reply] of result.rejected.entries()) {
    assert.equal(reply.stop, 'error')
    assert.deepEqual(reply.blocks, [])
    assert.match(reply.error, invalid[index])
  }
})
