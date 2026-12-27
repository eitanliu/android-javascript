const test = require('node:test')
const assert = require('node:assert/strict')
const sandbox = require('./sandbox.cjs')

// 不向缺少平台数据的会话复制构建机常量，已确认的提供程序使用同一个兼容宏。
test('tlsProviderVersion', async () => {
  const query = `[require('node:constants').OPENSSL_VERSION_NUMBER,
    require('node:crypto').constants.OPENSSL_VERSION_NUMBER, process.features.openssl_is_boringssl]`
  assert.equal(await (await sandbox())(query), '[null,null,false]')
  for (const version of [0x100020af, 0x1010007f, 0x1010107f]) {
    const run = await sandbox({}, {}, { tlsBoringSslVersion: version })
    assert.equal(await run(query), JSON.stringify([version, version, true]))
  }
})

// 验证打包产物在无 DOM、无 Node 环境中初始化。
test('isolatedValues', async () => {
  const run = await sandbox()
  assert.equal(await run('globalThis.x = 42'), '42')
  assert.equal(await run('Promise.resolve({x})'), '{"x":42}')
  assert.equal(await run('typeof document'), 'undefined')
  assert.equal(await (await sandbox())('typeof x'), 'undefined')
  await assert.rejects(run('Promise.reject(new Error("bad"))'), /bad/)
})

// 微任务注册同步返回 undefined，回调不接收 Promise 的默认参数。
test('microtaskRegistration', async () => {
  const run = await sandbox()
  assert.equal(await run(`
    const values = []
    const result = queueMicrotask((...args) => values.push(args.length))
    const tick = process.nextTick(value => values.push(value), 42)
    await Promise.resolve()
    ;[typeof result, typeof tick, ...values]
  `, true), '["undefined","undefined",0,42]')
  await assert.rejects(run('queueMicrotask(null)'), /Expected a function/)
  await assert.rejects(run('process.nextTick(42)'), /Expected a function/)
})

// Web Base64 接口接受可省略的填充，拒绝非字节字符和损坏的输入。
test('base64Validation', async () => {
  const run = await sandbox()
  assert.equal(await run("btoa(String.fromCharCode(0, 255))"), 'AP8=')
  assert.equal(await run("atob(' A P 8 ').charCodeAt(1)"), '255')
  for (const code of ["btoa('中文')", "atob('X')", "atob('A=BC')", "atob('!invalid%')"]) {
    await assert.rejects(run(code), { name: 'InvalidCharacterError' })
  }
})

// 验证异步函数体、定时器清除、微任务与宿主调用。
test('asyncTasks', async () => {
  const run = await sandbox({}, {
    echo: value => value,
    fail: () => { throw new Error('denied') },
  })
  assert.equal(await run(`
    const list = []
    const id = setTimeout(() => list.push('bad'), 0)
    clearTimeout(id)
    queueMicrotask(() => list.push('micro'))
    await new Promise(resolve => {
      const token = setInterval(v => {
        list.push(v)
        if (list.length === 3) {
          clearInterval(token)
          resolve()
        }
      }, 1, 'tick')
    })
    return host.echo(list)
  `, true), '["micro","tick","tick"]')
  await assert.rejects(run('host.fail()'), /denied/)
  assert.equal(await run('typeof host.other'), 'undefined')
})

// 验证 UTF-8、URL、事件和模块相对路径。
test('webAndCommonJs', async () => {
  const run = await sandbox({
    'lib/index.js': "module.exports = require('./value.json')",
    'lib/value.json': '{"n":42}',
  })
  assert.equal(await run("require('./lib').n"), '42')
  assert.equal(await run("new URL('/x?q=好', 'https://example.org').searchParams.get('q')"), '好')
  assert.equal(await run("new TextDecoder().decode(new TextEncoder().encode('你好🌍'))"), '你好🌍')
  assert.equal(await run("Buffer.from('hi').toString('hex')"), '6869')
  assert.equal(await run("require('node:path').join('a','b')"), 'a/b')
  assert.equal(await run("new (require('events'))().emit('foo')"), 'false')
  await assert.rejects(run("require('../lib')"), /Outside/)
})

// 验证末尾表达式、多行对象、注释、显式返回和只执行一次。
test('implicitReturn', async () => {
  const run = await sandbox()
  assert.equal(await run('const a = await Promise.resolve(40)\na + 2; // return', true), '42')
  assert.equal(await run('const n = 42;\n({\n  n\n});;', true), '{"n":42}')
  assert.equal(await run('function f() { return 42 }\nf()', true), '42')
  assert.equal(await run('if (true) return 42;\n0', true), '42')
  assert.equal(await run('const n = 42', true), 'undefined')
  assert.equal(await run('globalThis.calls = 0; ++calls', true), '1')
  assert.equal(await run('calls'), '1')
  await assert.rejects(run('const n = ;', true), /Unexpected token/)
})

// 克隆请求和响应保留独立的字节快照，已消费的请求体不能重复发送。
test('requestAndResponseBodies', async () => {
  const run = await sandbox()
  assert.equal(await run(`
    const bytes = new Uint8Array([1, 2, 3, 4])
    const req = new Request('https://example.org', { method: 'POST', body: bytes.subarray(1, 3) })
    const copy = req.clone()
    bytes.fill(0)
    const moved = new Request(req)
    const result = new Response(await moved.arrayBuffer())
    const again = result.clone()
    ;[req.bodyUsed, copy.bodyUsed, ...new Uint8Array(await copy.arrayBuffer()),
      ...new Uint8Array(await again.arrayBuffer()), result.bodyUsed]
  `, true), '[true,false,2,3,2,3,false]')
  await assert.rejects(run(`
    const req = new Request('https://example.org', { method: 'POST', body: 'hello' })
    await req.text()
    fetch(req)
  `, true), /Cannot construct a Request with a Request object that has already been used\./)
  await assert.rejects(run("new Request('https://example.org', {body: ''})"), /Request with GET\/HEAD method cannot have body\./)
  assert.equal(await run(`
    const response = new Response(null)
    await response.text()
    response.bodyUsed
  `, true), 'false')
})

// 与本机 Node 对拍查询字段重复、解码失败、数量限制及自定义编解码。
test('queryStringParity', async () => {
  const run = await sandbox()
  const qs = require('node:querystring')
  for (const sample of [
    'a=1&b=x%20y&b=2&c', 'q=a+b&c=%E0%A4%A', '__proto__=n&constructor=x',
    'x=a=b&z=%ZZ', 'q=汉字&x=%2B', 'a=1&a=2&b=3',
  ]) {
    const code = "require('node:querystring').parse(" + JSON.stringify(sample) + ", null, null, {maxKeys: 3})"
    assert.equal(await run(code), JSON.stringify(qs.parse(sample, null, null, { maxKeys: 3 })))
  }
  assert.equal(await run("require('querystring').unescapeBuffer('a+b', true).toString()"), 'a b')
  assert.equal(await run("require('querystring').parse('a=%20', null, null, { decodeURIComponent: s => s }).a"), '%20')
  assert.equal(await run("require('querystring').stringify({a: [1,2], b: 'x y'})"), 'a=1&a=2&b=x%20y')
})
