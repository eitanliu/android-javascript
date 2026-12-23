const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')

const folder = path.join(__dirname, '../contracts')
// trace_events 在原生 Node 退出时生成日志，放到构建目录。
const output = path.join(__dirname, '../../../build/node-audit')
fs.mkdirSync(output, { recursive: true })
process.chdir(output)
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
for (const name of fs.readdirSync(folder).filter(file => file.startsWith('parity-') && file.endsWith('.js'))) {
  // 原生进程执行与 Android 测试 APK 相同的断言，避免将本机隔离上下文误当作 Node 基线。
  test(name, async () => {
    const source = fs.readFileSync(path.join(folder, name), 'utf8')
    await new AsyncFunction('require', source)(require)
  })
}
