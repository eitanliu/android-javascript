// 只在未绑定套接字的真实 HTTP 对象上核对拒绝路径。正常写入和报头合并仍由原有契约独立验证。
function invalidHeaders(require) {
  const assert = require('node:assert/strict')
  const { OutgoingMessage } = require('node:http')
  const message = new OutgoingMessage()
  try {
    message.setHeader('X-Keep', 'before')
    for (const value of [null, {}]) {
      assert.throws(() => message.setHeaders(value), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' })
    }
    assert.throws(() => message.setHeaders(new Map([['bad name', 'value']])), {
      name: 'TypeError', code: 'ERR_INVALID_HTTP_TOKEN',
    })
    assert.throws(() => message.setHeaders(new Map([['X-Keep', 'bad\nvalue']])), {
      name: 'TypeError', code: 'ERR_INVALID_CHAR',
    })
    assert.equal(message.getHeader('X-Keep'), 'before')
    assert.deepEqual(message.getHeaderNames(), ['x-keep'])
    assert.equal(message.headersSent, false)
  } finally {
    message.destroy()
  }
  return 'ok'
}

async function invalidWrite(require) {
  const assert = require('node:assert/strict')
  const { OutgoingMessage } = require('node:http')
  const message = new OutgoingMessage()
  let callbacks = 0
  const done = () => { callbacks++ }
  try {
    assert.throws(() => message.write(null, done), { name: 'TypeError', code: 'ERR_STREAM_NULL_VALUES' })
    for (const chunk of [1, new Uint16Array(1)]) {
      assert.throws(() => message.write(chunk, done), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' })
    }
    assert.throws(() => message.write('value', done), {
      name: 'Error', code: 'ERR_METHOD_NOT_IMPLEMENTED', message: 'The _implicitHeader() method is not implemented',
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(callbacks, 0)
    assert.equal(message.headersSent, false)
    assert.equal(message.writableEnded, false)
    assert.equal(message.writableLength, 0)
  } finally {
    message.destroy()
  }
  return 'ok'
}

function invalidAppend(require) {
  const assert = require('node:assert/strict')
  const { ServerResponse } = require('node:http')
  const response = new ServerResponse({ method: 'GET', httpVersionMajor: 1, httpVersionMinor: 1 })
  const values = ['initial']
  try {
    response.setHeader('X-Repeat', values)
    assert.throws(() => response.appendHeader('X-Repeat', 'bad\nvalue'), { name: 'TypeError', code: 'ERR_INVALID_CHAR' })
    assert.throws(() => response.appendHeader('X-Repeat', undefined), {
      name: 'TypeError', code: 'ERR_HTTP_INVALID_HEADER_VALUE',
    })
    assert.throws(() => response.appendHeader('bad name', 'value'), { name: 'TypeError', code: 'ERR_INVALID_HTTP_TOKEN' })
    assert.equal(response.headersSent, false)
    assert.equal(response.getHeader('x-repeat'), values)
    assert.deepEqual(values, ['initial'])
    response.writeHead(200)
    assert.equal(response.headersSent, true)
    assert.throws(() => response.appendHeader('X-Repeat', 'later'), {
      name: 'Error', code: 'ERR_HTTP_HEADERS_SENT', message: 'Cannot append headers after they are sent to the client',
    })
    assert.deepEqual(response.getHeader('x-repeat'), ['initial'])
    assert.equal(response.socket, null)
  } finally {
    response.destroy()
  }
  return 'ok'
}

export function httpErrorCases() {
  return [
    ['set-headers', 'OutgoingMessage.prototype.setHeaders', invalidHeaders],
    ['write', 'OutgoingMessage.prototype.write', invalidWrite],
    ['append-header', 'ServerResponse.prototype.appendHeader', invalidAppend],
  ].map(([label, method, run]) => {
    const id = 'behavior/http-error-' + label
    const path = 'node:http.' + method
    return {
      id, filename: id + '.cjs', category: 'behavior', mode: 'default', modules: ['node:http'],
      apis: [path], verifiedApis: [path], verificationTypes: { [path]: 'error' },
      source: 'return await (' + run.toString() + ')(require)',
    }
  })
}
