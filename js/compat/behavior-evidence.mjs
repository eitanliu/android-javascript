// 只登记能从共享断言核对的路径。只检查签名、继承或描述符的路径不算调用成功。
function paths(prefix, kind, names) {
  return Object.fromEntries(names.trim().split(/\s+/).map(name => {
    const separator = name.startsWith('[') ? '' : '.'
    return ['node:' + prefix + separator + name, kind]
  }))
}

function members(types, kind, names) {
  return Object.assign({}, ...types.map(type => paths(type + '.prototype', kind, names)))
}

const promisify = '[Symbol.for("nodejs.util.promisify.custom")]'

export const evidence = {
  'parity-memory-wasi-volume': {
    'node:wasi.WASI': 'constructor',
    ...paths('wasi.WASI.prototype', 'call', 'initialize getImportObject'),
  },
  'parity-memory-typescript': {
    'node:module.findPackageJSON': 'call',
  },
  'parity-process-state': {
    'node:process.setUncaughtExceptionCaptureCallback': 'call',
    'node:process.hasUncaughtExceptionCaptureCallback': 'call',
  },
  'parity-process-capture': {
    ...paths('process', 'call', 'setUncaughtExceptionCaptureCallback hasUncaughtExceptionCaptureCallback'),
    'node:domain.create': 'call',
    ...paths('domain.Domain.prototype', 'call', 'enter exit'),
  },
  'parity-diagnostics-channel': {
    ...paths('diagnostics_channel', 'call', 'channel hasSubscribers subscribe unsubscribe tracingChannel'),
    'node:diagnostics_channel.Channel': 'prototype',
    'node:diagnostics_channel.Channel.prototype.hasSubscribers': 'getter',
    ...paths('diagnostics_channel.Channel.prototype', 'call', 'subscribe unsubscribe'),
    'node:diagnostics_channel.Channel.prototype.publish': 'event',
  },
  'parity-domain': {
    'node:domain.active': 'value',
    'node:domain.create': 'call',
    'node:domain.createDomain': 'value',
    'node:domain.Domain': 'prototype',
    'node:domain.Domain.prototype.members': 'value',
    ...paths('domain.Domain.prototype', 'call', 'enter exit add remove run intercept bind'),
    'node:process.setUncaughtExceptionCaptureCallback': 'error',
    'node:process.hasUncaughtExceptionCaptureCallback': 'call',
    'node:events.usingDomains': 'value',
  },
  'parity-module-hooks': {
    'node:module.wrap': 'call',
    'node:module.constants': 'value',
    'node:module.globalPaths': 'value',
    'node:module.findPackageJSON': 'error',
    'node:module.registerHooks': 'call',
  },
  'parity-timers': {
    ...paths('timers', 'getter', 'setTimeout' + promisify + ' setImmediate' + promisify),
    ...paths('timers', 'call', 'setTimeout clearTimeout'),
    ...paths('timers/promises', 'call', 'setTimeout setInterval'),
    'node:timers/promises.setImmediate': 'error',
    ...paths('perf_hooks', 'call', 'createSlidingWindowHistogram monitorEventLoopDelay'),
  },
  'parity-timers-official': {
    ...paths('timers', 'call', 'setTimeout setImmediate'),
    'node:timers/promises.scheduler': 'value',
    'node:async_hooks.AsyncLocalStorage.prototype.getStore': 'call',
    'node:async_hooks.AsyncLocalStorage.prototype.run': 'call',
  },
  'parity-mock-timers': {
    'node:test.mock': 'value',
    ...paths('timers', 'call', 'setTimeout setImmediate promises.setTimeout'),
    ...paths('timers/promises', 'call', 'setImmediate setTimeout'),
  },
  // 这三份脚本位于 host-contracts，每例独占一个可写的临时目录。
  'parity-fs-overloads': {
    ...paths('fs', 'call', 'open read write readv fstat ftruncate stat'),
    'node:fs.Stats': 'prototype',
    ...paths('fs/promises', 'call', 'stat unlink'),
  },
  'parity-path-component': {
    ...paths('fs.promises', 'error', 'access stat lstat realpath readdir open'),
    ...paths('fs.promises', 'call', 'writeFile readFile mkdir symlink'),
    'node:fs.statSync': 'error',
  },
  'parity-stream-write': {
    ...paths('fs', 'call', 'writeFile writeFileSync'),
    ...paths('fs/promises', 'call', 'open readFile writeFile appendFile'),
    'node:stream.Readable.from': 'call',
  },
  'parity-memory': {
    ...paths('fs', 'call', `
      mkdtempDisposableSync writeFileSync existsSync mkdirSync openSync writevSync readvSync
      promises.cp globSync opendirSync Dir.prototype.readSync promises.opendir openAsBlob
      Utf8Stream.prototype.flushSync readFileSync promises.rm
    `),
    'node:fs.Utf8Stream': 'constructor',
    ...paths('process', 'call', 'chdir loadEnvFile'),
  },
  'parity-memory-operations': {
    ...paths('fs', 'call', `
      mkdirSync writeFileSync appendFileSync readFileSync statSync accessSync openSync writeSync readSync
      ftruncateSync fstatSync futimesSync linkSync truncateSync unlinkSync cpSync copyFileSync renameSync
      symlinkSync lstatSync Stats.prototype.isSymbolicLink readlinkSync realpathSync readdirSync rmdirSync existsSync
    `),
    'node:process.chdir': 'call',
  },
  'parity-memory-metadata': {
    ...paths('fs', 'call', `
      writeFileSync statSync mkdirSync utimesSync symlinkSync lutimesSync lstatSync promises.lutimes
      promises.lstat unlinkSync lutimes statfsSync promises.statfs statfs
    `),
    ...paths('process', 'call', 'chdir umask'),
  },
  'parity-memory-fs-streams': {
    ...paths('fs', 'constructor', 'ReadStream WriteStream Utf8Stream'),
    'node:fs.createWriteStream': 'error',
    'node:fs.WriteStream.prototype.destroySoon': 'prototype',
    'node:fs.ReadStream.pipeline': 'prototype',
    ...paths('fs', 'call', 'readFileSync fstatSync openSync'),
    'node:stream.duplexPair': 'signature',
  },
  'parity-file-dispose': {
    'node:fs.exists': 'error',
    ['node:fs.exists' + promisify]: 'call',
    'node:fs.Utf8Stream.prototype[Symbol.dispose]': 'borrowed',
    'node:fs/promises.opendir': 'value',
  },
  'parity-http-stream-shape': {
    'node:http.Agent': 'prototype',
    'node:https.Agent': 'prototype',
    'node:http.Agent.prototype.getName': 'call',
    'node:http.ClientRequest': 'constructor',
    ...paths('http.ClientRequest.prototype', 'call', 'flushHeaders write end'),
    'node:http.OutgoingMessage': 'constructor',
    'node:http.OutgoingMessage.prototype.pipe': 'error',
    'node:http.ServerResponse.prototype.pipe': 'error',
    'node:http.ClientRequest.prototype.pipe': 'error',
    ...paths('http.OutgoingMessage.prototype', 'call', 'destroy cork uncork write end flushHeaders setHeaders'),
    'node:http.IncomingMessage': 'constructor',
    ...paths('http.IncomingMessage.prototype', 'getter', 'headersDistinct trailers signal'),
    'node:http.ServerResponse': 'constructor',
    ...paths('http.ServerResponse.prototype', 'call', 'assignSocket setHeader writeHead flushHeaders write end'),
    'node:http.ServerResponse.prototype.appendHeader': 'call',
  },
  'parity-inspect-events': {
    ...paths('http', 'constructor', 'MessageEvent CloseEvent'),
    ...members(['http.MessageEvent', 'http.CloseEvent'], 'getter', 'cancelable defaultPrevented'),
    ...members(['http.MessageEvent', 'http.CloseEvent'], 'call', 'preventDefault'),
    'node:http.WebSocket': 'prototype',
    'node:assert/strict.AssertionError': 'constructor',
    'node:tty.ReadStream.prototype.setRawMode': 'borrowed',
    'node:util.inspect': 'call',
  },
  'parity-websocket': {
    'node:http.WebSocket': 'error',
    ...paths('http.WebSocket', 'value', 'CONNECTING CLOSED'),
    ...paths('http', 'constructor', 'CloseEvent MessageEvent'),
    ...paths('http.CloseEvent.prototype', 'getter', 'code wasClean'),
    ...paths('http.MessageEvent.prototype', 'getter', 'data origin'),
  },
  'parity-stream-completion': {
    ...paths('stream', 'call', 'isReadable isWritable isErrored isDisturbed Readable.isDisturbed addAbortSignal finished'),
    'node:stream/promises.finished': 'call',
    'node:stream/web.ReadableStream.from': 'call',
  },
  'parity-memory-file-dispose': {
    ...paths('fs/promises', 'call', 'opendir readFile'),
    ...paths('fs.Dir.prototype', 'call', '[Symbol.dispose] [Symbol.asyncDispose]'),
    'node:fs.Utf8Stream.prototype[Symbol.dispose]': 'call',
  },
  'parity-fs-signatures': {
    ...paths('fs', 'signature', `
      read readSync writeSync readvSync writev writevSync writeFile writeFileSync copyFile copyFileSync openSync
      accessSync rename renameSync mkdirSync readFileSync stat statSync ftruncate ftruncateSync closeSync Dir
    `),
    ...paths('fs/promises', 'signature', 'stat lstat statfs access glob rm rmdir mkdtempDisposable'),
    ...paths('fs', 'error', 'readFile open readv write access mkdir close'),
    ...paths('fs', 'constructor', 'Stats Dirent'),
    ...paths('fs.Stats.prototype', 'call', 'isDirectory isFile'),
    'node:fs.Stats.prototype.atime': 'getter',
    'node:fs.Dirent.prototype.isFile': 'call',
    'node:fs.Dir.prototype.readSyncRecursive': 'descriptor',
  },
  'parity-stream-surface': {
    ...paths('http', 'prototype', 'IncomingMessage IncomingMessage.finished'),
    ...paths('http2', 'prototype', 'Http2ServerRequest Http2ServerRequest.finished'),
    'node:http2.Http2ServerRequest.prototype.read': 'descriptor',
    'node:stream.Readable.prototype.compose': 'call',
    ...members(['stream.Duplex', 'stream.Transform', 'stream.PassThrough', 'http.IncomingMessage',
      'http2.Http2ServerRequest'], 'descriptor', 'compose'),
    ...members(['stream/web.ReadableStream', 'stream/web.WritableStream'], 'getter', `
      [Symbol.for("nodejs.webstream.isClosedPromise")] [Symbol.for("nodejs.stream.errored")]
    `),
    ...members(['stream/web.ReadableStream', 'stream/web.WritableStream'], 'call',
      '[Symbol.for("nodejs.webstream.controllerErrorFunction")]'),
    'node:stream/web.ReadableStream.prototype[Symbol.for("nodejs.stream.readable")]': 'getter',
    'node:stream/web.WritableStream.prototype[Symbol.for("nodejs.stream.writable")]': 'getter',
    'node:http.validateHeaderName': 'signature',
    'node:http.validateHeaderName.withoutStackTrace': 'error',
    'node:http.validateHeaderValue': 'error',
    'node:http.validateHeaderValue.withoutStackTrace': 'call',
    ...paths('http', 'constructor', 'MessageEvent CloseEvent'),
    ...paths('http.MessageEvent.prototype', 'getter', 'data origin ports defaultPrevented isTrusted'),
    'node:http.MessageEvent.prototype.returnValue': 'setter',
    ...paths('http.CloseEvent.prototype', 'getter', 'code reason'),
    'node:http.WebSocket.prototype.send': 'descriptor',
    'node:https.Agent': 'constructor',
    'node:https.Agent.prototype.getName': 'call',
  },
  'parity-transport-surface': {
    'node:net.Socket': 'constructor',
    'node:net.Socket.prototype.isPaused': 'call',
    ...paths('net.Socket.prototype', 'call', 'read pause resume end'),
    // 这些派生类型只比较了方法身份，实际读写发生在未连接的 Socket 上。
    ...members(['net.Stream', 'tls.TLSSocket', 'tty.ReadStream', 'tty.WriteStream'], 'prototype',
      'read pause resume end'),
    'node:net.createServer': 'call',
    'node:tls.createServer': 'call',
    'node:tls.createSecureContext': 'constructor',
    'node:tls.TLSSocket.prototype.exportKeyingMaterial': 'signature',
    'node:child_process.ChildProcess': 'constructor',
    'node:child_process.ChildProcess.prototype.kill': 'call',
    'node:child_process.ChildProcess.prototype[Symbol.dispose]': 'call',
    ...paths('child_process.ChildProcess.prototype', 'descriptor', 'spawn ref unref'),
    ...paths('child_process', 'descriptor', 'exec' + promisify + ' execFile' + promisify),
    ...paths('worker_threads.Worker.prototype', 'signature', 'postMessage terminate'),
    'node:worker_threads.MessagePort.prototype.addEventListener': 'event',
    'node:worker_threads.MessagePort.prototype.removeEventListener': 'prototype',
    'node:worker_threads.MessagePort.prototype.hasRef': 'call',
    'node:worker_threads.MessagePort.prototype.postMessage': 'call',
  },
  'parity-util-surface': {
    'node:util.types': 'value',
    // 检查函数从 util/types 取出，util.types 在这个脚本里只做对象同一性比较。
    ...paths('util/types', 'call', `
      isProxy isExternal isModuleNamespaceObject isArgumentsObject isNativeError isPromise isKeyObject isCryptoKey
      isAsyncFunction isGeneratorFunction isGeneratorObject isMapIterator isDate isMap isSet isRegExp
      isNumberObject isUint8Array isDataView
    `),
    'node:assert/strict.AssertionError': 'constructor',
    'node:buffer.SlowBuffer': 'prototype',
    ...members(['util.TextEncoder', 'util.TextDecoder', 'buffer.Blob', 'buffer.File'], 'descriptor', '[Symbol.toStringTag]'),
    'node:util.MIMEType': 'constructor',
    ...paths('util.MIMEType.prototype', 'setter', 'type subtype'),
    'node:util.MIMEType.prototype.toString': 'call',
    'node:util.MIMEParams.prototype.set': 'error',
    'node:util.debuglog': 'signature',
    'node:util.debug': 'value',
    'node:util.styleText': 'call',
  },
  'parity-util': {
    ...paths('util', 'call', `
      format formatWithOptions styleText MIMEType.parse MIMEParams.prototype.get MIMEParams.prototype.set MIMEParams.prototype.toString
      isPartialDeepStrictEqual toUSVString diff parseEnv parseArgs getSystemErrorName convertProcessSignalToExitCode
      debounce throttle
    `),
    'node:util.MIMEType': 'constructor',
    'node:util.MIMEType.prototype.essence': 'getter',
    'node:util.MIMEParams': 'prototype',
  },
  'parity-function-properties': {
    ...paths('http', 'call', 'validateHeaderName.withoutStackTrace validateHeaderValue.withoutStackTrace'),
    ...paths('os', 'call', 'hostname.withoutStackTrace homedir.withoutStackTrace uptime.withoutStackTrace'),
    ...paths('util', 'call', 'inspect formatWithOptions'),
    'node:util.inspect.custom': 'value',
    'node:util.inspect.defaultOptions': 'getter',
  },
  'parity-webcrypto-types': {
    ...paths('util.types', 'call', 'isKeyObject isCryptoKey'),
    'node:crypto.webcrypto': 'getter',
    'node:crypto.subtle': 'getter',
    'node:crypto.getRandomValues': 'call',
  },
  'parity-crypto-interface': {
    ...paths('crypto', 'signature', `
      checkPrime checkPrimeSync createCipheriv createDecipheriv createDiffieHellman generatePrimeSync
      generateKeyPairSync randomFillSync scrypt scryptSync
    `),
    ...paths('crypto', 'call', 'getCipherInfo randomFill timingSafeEqual hash ECDH.convertKey'),
    'node:crypto.randomUUIDv7': 'error',
    ...paths('crypto', 'constructor', 'Cipheriv Decipheriv DiffieHellman DiffieHellmanGroup ECDH'),
    ...paths('crypto.Cipheriv.prototype', 'descriptor', 'update final'),
    ...paths('crypto.Cipheriv.prototype', 'call', 'setAutoPadding setAAD getAuthTag'),
    ...paths('crypto.Decipheriv.prototype', 'call', 'setAuthTag setAAD update final'),
    'node:crypto.Decipheriv.prototype.setAutoPadding': 'descriptor',
    ...members(['crypto.DiffieHellman', 'crypto.DiffieHellmanGroup'], 'descriptor',
      'generateKeys computeSecret getPublicKey getPrivateKey'),
    ...paths('crypto.DiffieHellman.prototype', 'descriptor', 'setPublicKey setPrivateKey getGenerator'),
    'node:crypto.DiffieHellman.prototype.getPrime': 'call',
    ...paths('crypto.DiffieHellmanGroup.prototype', 'call', 'getPrime getGenerator'),
    ...paths('crypto.ECDH.prototype', 'descriptor', 'computeSecret setPublicKey setPrivateKey getPrivateKey'),
    ...paths('crypto.ECDH.prototype', 'call', 'generateKeys getPublicKey'),
  },
}
