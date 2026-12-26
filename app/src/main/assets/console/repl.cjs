// 使用真实 REPL 的行缓冲、上下文与点命令。输入和回显均由宿主当前页面提供。
module.exports = async function run(terminal) {
  const { PassThrough } = require('node:stream')
  const { once } = require('node:events')
  const input = new PassThrough()
  const output = new PassThrough()
  let writes = Promise.resolve()
  function print(text) {
    writes = writes.then(() => terminal.print(text))
  }
  output.setEncoding('utf8')
  output.on('data', print)
  const server = require('node:repl').start({
    input, output, prompt: '> ', terminal: false, useColors: false,
  })
  const exit = once(server, 'exit')
  async function pump() {
    while (!server.closed) {
      const line = await terminal.read()
      if (line === null || server.closed) break
      print(line)
      input.write(line)
    }
    input.end()
    await exit
  }
  try {
    await Promise.race([pump(), exit])
    await writes
  } finally {
    if (!server.closed) server.close()
    input.destroy()
    output.destroy()
  }
}
