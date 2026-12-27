// 在发送和首个响应块各交付一次回执。服务端等到回执才继续，不允许读取完整响应后补发诊断事件。
module.exports = async function check(origin, seen) {
  const assert = require('node:assert/strict')
  const dc = require('node:diagnostics_channel')
  const events = []
  const received = Promise.withResolvers()
  const stages = ['create', 'bodyChunkSent', 'bodySent', 'headers', 'bodyChunkReceived', 'trailers', 'error']
  const channels = stages.map(stage => 'undici:request:' + stage)
  const notify = (data, name) => {
    const stage = name.split(':').at(-1)
    events.push({ stage, ...data })
    if (stage === 'bodySent') seen('sent')
    if (stage === 'bodyChunkReceived' && data.chunk.toString() === 'first') {
      seen('first')
      received.resolve()
    }
  }
  for (const name of channels) dc.subscribe(name, notify)
  try {
    const pending = fetch(origin + '/stream?value=1#ignored', { method: 'POST', body: 'hello' })
    assert.equal(events[0]?.stage, 'create')
    const result = await pending
    await received.promise
    assert.equal(result.bodyUsed, false)
    assert.equal(await result.text(), 'firstsecond')
    assert.deepEqual(events.map(event => event.stage), [
      'create', 'bodyChunkSent', 'bodySent', 'headers', 'bodyChunkReceived', 'bodyChunkReceived', 'trailers',
    ])
    const { request } = events[0]
    assert.ok(events.every(event => event.request === request))
    assert.equal(request.method, 'POST')
    assert.equal(request.origin, origin)
    assert.equal(request.path, '/stream?value=1')
    assert.equal(request.contentLength, 5)
    assert.equal(request.contentType, 'text/plain;charset=UTF-8')
    assert.equal(request.completed, true)
    assert.equal(request.aborted, false)
    assert.equal(events[1].chunk.constructor.name, 'Uint8Array')
    assert.equal(Buffer.from(events[1].chunk).toString(), 'hello')
    const { response } = events[3]
    assert.equal(response.statusCode, 200)
    assert.equal(response.statusText, 'OK')
    assert.ok(response.headers.every(Buffer.isBuffer))
    assert.ok(response.headers.some(value => value.toString().toLowerCase() === 'text/event-stream'))
    assert.ok(Buffer.isBuffer(events[4].chunk))
    assert.equal(events[5].chunk.toString(), 'second')
    assert.deepEqual(events[6].trailers.map(item => item.toString().toLowerCase()), ['x-end', 'done'])
    return 'ok'
  } finally {
    for (const name of channels) dc.unsubscribe(name, notify)
  }
}

// 流式上传的两块分别可见，收到首块后取消应有一次错误通知，不再交付结束事件。
module.exports.cancel = async function cancel(origin) {
  const assert = require('node:assert/strict')
  const dc = require('node:diagnostics_channel')
  const events = []
  const stages = ['create', 'bodyChunkSent', 'bodySent', 'headers', 'bodyChunkReceived', 'trailers', 'error']
  const channels = stages.map(stage => 'undici:request:' + stage)
  const notify = (data, name) => events.push({ stage: name.split(':').at(-1), ...data })
  for (const name of channels) dc.subscribe(name, notify)
  try {
    const controller = new AbortController()
    const body = new ReadableStream({
      start(stream) {
        stream.enqueue(Uint8Array.of(1, 2, 3))
        stream.enqueue(Uint8Array.of(4, 5))
        stream.close()
      },
    })
    const result = await fetch(origin + '/cancel', {
      method: 'POST', duplex: 'half', body, signal: controller.signal,
      headers: { 'user-agent': 'client', 'accept-language': 'zh', accept: 'text/plain' },
    })
    const reader = result.body.getReader()
    assert.equal((await reader.read()).done, false)
    controller.abort()
    await assert.rejects(reader.read(), { name: 'AbortError' })
    assert.deepEqual(events.map(event => event.stage), [
      'create', 'bodyChunkSent', 'bodyChunkSent', 'bodySent', 'headers', 'bodyChunkReceived', 'error',
    ])
    assert.ok(events.every(event => event.request === events[0].request))
    assert.equal(events[0].request.contentLength, null)
    assert.deepEqual([...events[1].chunk, ...events[2].chunk], [1, 2, 3, 4, 5])
    assert.equal(events.at(-1).error.name, 'AbortError')
    assert.equal(events.at(-1).request.completed, false)
    return 'ok'
  } finally {
    for (const name of channels) dc.unsubscribe(name, notify)
  }
}
