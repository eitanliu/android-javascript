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
  // 此 isolate 只运行当前 REPL。脚本标准流与表达式结果按写入顺序交给同一页面。
  for (const name of ['stdout', 'stderr']) {
    Object.defineProperty(process, name, { value: output, configurable: true, enumerable: true })
  }
  let reset = false
  const server = require('node:repl').start({
    input, output, prompt: '> ', terminal: false, useColors: false, useGlobal: true,
  })
  server.defineCommand('clear', {
    help: 'Reset the session and keep working files',
    action() {
      reset = true
      this.close()
    },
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
    return reset
  } finally {
    if (!server.closed) server.close()
    input.destroy()
    output.destroy()
  }
}
