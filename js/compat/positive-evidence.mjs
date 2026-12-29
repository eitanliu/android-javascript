export const positiveEvidence = {
  // 只使用自定义内存回调，不从该样本推断已获得宿主文件权限。
  'parity-custom-file-streams': {
    'node:fs.createReadStream': 'call',
    'node:fs.createWriteStream': 'call',
    'node:fs.ReadStream': 'constructor',
    'node:fs.WriteStream': 'constructor',
    'node:fs.ReadStream.prototype.pending': 'getter',
    'node:fs.WriteStream.prototype.pending': 'getter',
  },
  'parity-buffer-transcode': {
    'node:buffer.transcode': 'call',
  },
  'parity-repl-terminal': {
    'node:repl.start': 'call',
    'node:repl.REPLServer': 'constructor',
    'node:repl.REPLServer.prototype.getPrompt': 'call',
    'node:repl.REPLServer.prototype.write': 'call',
    'node:repl.REPLServer.prototype.getCursorPos': 'call',
    'node:repl.REPLServer.prototype.on': 'call',
    'node:repl.REPLServer.prototype.once': 'call',
    'node:repl.REPLServer.prototype.close': 'call',
  },
  'parity-tty-cancel': {
    'node:tty.ReadStream': 'constructor',
    'node:tty.ReadStream.prototype.setRawMode': 'call',
    'node:tty.ReadStream.prototype.write': 'call',
    'node:tty.ReadStream.prototype.destroy': 'call',
  },
  'parity-tty-loopback': {
    'node:tty.isatty': 'call',
    'node:tty.ReadStream': 'constructor',
    'node:tty.WriteStream': 'constructor',
    'node:tty.ReadStream.prototype.setRawMode': 'call',
    'node:tty.WriteStream.prototype.getWindowSize': 'call',
    ...Object.fromEntries(['ReadStream', 'WriteStream'].flatMap(type =>
      ['read', 'pause', 'resume', 'compose', 'end'].map(name => ['node:tty.' + type + '.prototype.' + name, 'call']))),
  },
  'parity-memory-directory-callbacks': {
    'node:fs.access': 'call',
    'node:fs.mkdir': 'call',
    'node:fs.mkdirSync': 'call',
    'node:fs.readFile': 'call',
    'node:fs.lchmod': 'call',
    'node:fs.lchmodSync': 'call',
    'node:fs.promises.mkdir': 'call',
    'node:fs.promises.stat': 'call',
    'node:fs.promises.opendir': 'call',
    // 实例来自 opendir，检查返回对象的公开类型和实际迭代，不直接构造目录。
    'node:fs.Dir': 'value',
    'node:fs.Dir.prototype.path': 'getter',
    'node:fs.Dir.prototype[Symbol.asyncIterator]': 'call',
    'node:fs.Dir.prototype.readSync': 'error',
  },
  'parity-path-glob': {
    'node:path.matchesGlob': 'call',
    'node:path.posix.matchesGlob': 'call',
    'node:path.win32.matchesGlob': 'call',
    'node:path/posix.matchesGlob': 'call',
    'node:path/win32.matchesGlob': 'call',
  },
  'parity-header-uuid': {
    'node:http.validateHeaderValue': 'call',
    'node:crypto.randomUUIDv7': 'call',
  },
}
