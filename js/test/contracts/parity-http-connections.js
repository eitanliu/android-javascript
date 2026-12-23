const assert = require('node:assert/strict')
const { once } = require('node:events')
for (const api of [require('node:http'), require('node:https')]) {
  for (const mode of ['throw', 'callback', 'delayed', 'agent']) {
    const events = []
    const cause = Object.assign(new Error('connection failure'), { code: 'EACCES' })
    const createConnection = (options, callback) => {
      events.push('connect')
      assert.equal(options.host, 'example.test')
      assert.equal(Number(options.port), 18080)
      assert.equal(options.path, mode === 'agent' ? null : undefined)
      if (mode === 'throw') throw cause
      if (mode === 'callback') callback(cause)
      else setTimeout(() => {
        callback(cause)
        callback(new Error('duplicate'))
      }, 5)
    }
    const options = { host: 'example.test', port: 18080, path: '/path', createConnection }
    if (mode === 'agent') {
      options.agent = new api.Agent()
      options.agent.createConnection = createConnection
      options.createConnection = () => assert.fail('Unexpected direct connection')
    }
    const request = api.request(options)
    events.push('created')
    assert.equal(request.agent, options.agent)
    request.on('socket', () => events.push('socket'))
    request.on('finish', () => events.push('finish'))
    const failure = once(request, 'error')
    request.end()
    const [error] = await failure
    assert.equal(error, cause)
    assert.deepStrictEqual(events, ['connect', 'created'])
    request.destroy()
    options.agent?.destroy()
  }
}
'ok'
