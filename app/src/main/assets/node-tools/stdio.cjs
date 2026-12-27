const childProcess = require('node:child_process')

// 独立会话没有可继承的系统 stderr，保留官方服务协议的两条二进制管道并单独接收诊断。
exports.spawn = (file, args, options) => {
  const child = childProcess.spawn(file, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stderr.on('data', chunk => console.error(chunk.toString()))
  return child
}
