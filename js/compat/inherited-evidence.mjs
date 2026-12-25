// 逐个列出共享脚本真正调用的继承入口。构造、属性读取和错误路径保留不同的证据类型。
function checks(prefixes, names, kind = 'call') {
  const rows = []
  for (const prefix of prefixes.split(' ')) {
    for (const key of names.trim().split(/\s+/)) rows.push(['node:' + prefix + '.' + key, kind])
  }
  return Object.fromEntries(rows)
}

const inputs = 'http.IncomingMessage http2.Http2ServerRequest'
const sockets = 'tls.TLSSocket.prototype tty.ReadStream.prototype tty.WriteStream.prototype'

export const inheritedEvidence = {
  'parity-inherited-http-streams': {
    ...checks(inputs, 'Readable Writable Duplex Transform PassThrough Stream', 'constructor'),
    ...checks(inputs, 'isDisturbed isErrored isReadable pipeline addAbortSignal finished destroy compose prototype.compose'),
    ...checks('stream.Duplex stream.Transform stream.PassThrough', 'prototype.compose'),
    'node:http.validateHeaderName': 'call',
    'node:http2.Http2ServerRequest.prototype.read': 'call',
  },
  'parity-inherited-sockets': {
    // 借用真实方法作用于未连接的 Socket，不表示终端设备或 TLS 传输已验证。
    ...checks(sockets, 'pause resume read end compose', 'borrowed'),
    ...checks('net.Stream.prototype', 'pause resume read end compose'),
    'node:net.Socket.prototype.compose': 'call',
  },
  'parity-inherited-events': {
    ...checks('http.CloseEvent.prototype', 'returnValue bubbles composed isTrusted', 'getter'),
    ...checks('http.MessageEvent.prototype', 'lastEventId source bubbles composed', 'getter'),
    'node:http.MessageEvent.prototype.initMessageEvent': 'call',
    ...checks('http.WebSocket.prototype', 'close send readyState bufferedAmount url extensions protocol binaryType', 'error'),
    'node:worker_threads.MessagePort.prototype.removeEventListener': 'event',
    'node:stream/web.ReadableStream.prototype[Symbol.for("nodejs.stream.disturbed")]': 'getter',
  },
  'parity-inherited-zlib': {
    ...checks('zlib', `
      Deflate.prototype.compose Inflate.prototype.compose DeflateRaw.prototype.compose InflateRaw.prototype.compose
      Gzip.prototype.compose Gunzip.prototype.compose Unzip.prototype.compose BrotliCompress.prototype.compose
      BrotliDecompress.prototype.compose ZstdCompress.prototype.compose ZstdDecompress.prototype.compose
    `),
  },
  'parity-memory-file-lifecycle': {
    ...checks('fs', `
      appendFile chown chownSync chmod chmodSync closeSync copyFile cp fchown fchownSync fchmod fchmodSync
      fdatasync fdatasyncSync fsync fsyncSync futimes lchown lchownSync link lstat mkdtemp mkdtempSync readdir
      readlink realpath realpath.native realpathSync.native rename rm rmSync rmdir symlink truncate unlink utimes writev
      Dir.prototype.readSyncRecursive FileReadStream.prototype.compose ReadStream.prototype.compose
    `),
    ...checks('fs', 'lchmod lchmodSync Dir', 'error'),
    ...checks('fs.Stats.prototype', 'isBlockDevice isCharacterDevice isFIFO isSocket'),
    ...checks('fs.promises fs/promises', 'copyFile glob rmdir mkdtempDisposable'),
    ...checks('fs/promises', 'cp rm lstat statfs'),
  },
}
