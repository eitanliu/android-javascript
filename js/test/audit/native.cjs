const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const folder = path.join(__dirname, '../contracts')
// trace_events 在原生 Node 退出时生成日志，放到构建目录。
const output = path.join(__dirname, '../../../build/node-audit')
fs.mkdirSync(output, { recursive: true })
process.chdir(output)
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const exits = path.join(__dirname, '../process-exit')
for (const name of fs.readdirSync(exits).filter(file => file.endsWith('.js'))) {
  // 每个退出脚本使用独立进程，避免退出回调或捕获器影响测试运行器。
  test(name, () => {
    const result = spawnSync(process.execPath, [path.join(exits, name)], { encoding: 'utf8', timeout: 5000 })
    const code = result.signal ? 128 + require('node:os').constants.signals[result.signal] : result.status
    assert.equal(code, Number(/-(\d+)\.js$/.exec(name)[1]), result.error?.message ?? result.stderr)
    if (name.startsWith('interrupt-')) assert.match(result.stderr, /KEYBOARD_INTERRUPT/)
  })
}
for (const name of fs.readdirSync(folder).filter(file => file.startsWith('parity-') && file.endsWith('.js'))) {
  // 原生进程执行与 Android 测试 APK 相同的断言，避免将本机隔离上下文误当作 Node 基线。
  test(name, async () => {
    const source = fs.readFileSync(path.join(folder, name), 'utf8')
    await new AsyncFunction('require', source)(require)
  })
}

const host = path.join(__dirname, '../host-contracts')
for (const name of fs.readdirSync(host).filter(file => file.endsWith('.js'))) {
  // 原生文件用例和 Android 仪器测试各使用独占的空目录。
  test(name, async () => {
    const source = fs.readFileSync(path.join(host, name), 'utf8')
    const dir = fs.mkdtempSync(path.join(output, 'host-'))
    try {
      process.chdir(dir)
      await new AsyncFunction('require', source)(require)
    } finally {
      process.chdir(output)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
}
