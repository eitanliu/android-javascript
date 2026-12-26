// 每一条映射都有对应的调用、返回值、事件或异常断言。子进程及 CPU 项不要求命令执行或宿主计数权限。
const custom = '[Symbol.for("nodejs.util.promisify.custom")]'

export const transportEvidence = {
  'parity-transport-values': {
    'node:buffer.SlowBuffer.BYTES_PER_ELEMENT': 'value',
    'node:buffer.SlowBuffer.of': 'call',
    'node:buffer.SlowBuffer.from': 'call',
    'node:buffer.SlowBuffer[Symbol.species]': 'getter',
    'node:buffer.Blob.prototype[Symbol.toStringTag]': 'value',
    'node:buffer.File.prototype[Symbol.toStringTag]': 'value',
    'node:child_process.ChildProcess.prototype.spawn': 'error',
    'node:child_process.spawn': 'error',
    'node:child_process.exec': 'error',
    'node:child_process.execFile': 'error',
    'node:child_process.fork': 'error',
    'node:cluster.fork': 'error',
    'node:child_process.ChildProcess.prototype.ref': 'call',
    'node:child_process.ChildProcess.prototype.unref': 'call',
    ['node:child_process.exec' + custom]: 'error',
    ['node:child_process.execFile' + custom]: 'error',
    'node:process.cpuUsage': 'error',
    'node:process.threadCpuUsage': 'error',
    'node:stream/web.ReadableStream.prototype[Symbol.for("nodejs.stream.disturbed")]': 'getter',
    'node:worker_threads.MessagePort.prototype.removeEventListener': 'event',
  },
  'parity-transport-streams': {
    ...Object.fromEntries(['stream.Duplex', 'stream.Transform', 'stream.PassThrough',
      'net.Socket', 'net.Stream', 'tls.TLSSocket'].map(name => ['node:' + name + '.prototype.compose', 'call'])),
    ...Object.fromEntries(['net.Stream', 'tls.TLSSocket'].flatMap(type =>
      ['pause', 'read', 'resume', 'end'].map(name => ['node:' + type + '.prototype.' + name, 'call']))),
    'node:tls.TLSSocket.prototype.exportKeyingMaterial': 'error',
    'node:repl.REPLServer.prototype.emit': 'event',
  },
  'parity-https-agent-actions': {
    'node:https.Agent.prototype.createConnection': 'error',
    'node:https.Agent.prototype.addRequest': 'call',
    'node:https.Agent.prototype.keepSocketAlive': 'call',
  },
}
