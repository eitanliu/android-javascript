export const positiveEvidence = {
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
  'parity-header-uuid': {
    'node:http.validateHeaderValue': 'call',
    'node:crypto.randomUUIDv7': 'call',
  },
}
