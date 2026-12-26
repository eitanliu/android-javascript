import { readFileSync } from 'node:fs'

// 目录实例只能从三个公开入口取得，构造器路径仅登记身份。分别验证内存卷和授权目录。
export function directoryCases() {
  const source = readFileSync(new URL('../test/host-contracts/parity-directory-handles.js', import.meta.url), 'utf8')
  const verificationTypes = {
    'node:fs.Dir': 'value',
    'node:fs.Dir.prototype.path': 'getter',
    'node:fs.opendir': 'call',
    'node:fs.opendirSync': 'call',
    'node:fs.promises.opendir': 'call',
    'node:fs/promises.opendir': 'call',
    ...Object.fromEntries([
      'read', 'readSync', 'readSyncRecursive', 'close', 'closeSync', 'entries',
    ].map(name => ['node:fs.Dir.prototype.' + name, 'call'])),
    ...Object.fromEntries(['asyncIterator', 'dispose', 'asyncDispose'].map(name =>
      ['node:fs.Dir.prototype[Symbol.' + name + ']', 'call'])),
  }
  const apis = Object.keys(verificationTypes)
  return ['memory', 'files'].map(mode => ({
    id: 'behavior/directory-handles-' + mode, filename: 'behavior/directory-handles-' + mode + '.cjs',
    category: 'behavior', mode, modules: ['node:fs', 'node:fs/promises'], apis, verifiedApis: apis, verificationTypes,
    source: source + "\nreturn 'ok'",
  }))
}
