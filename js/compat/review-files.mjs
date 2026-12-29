// 原生端在独立临时工作目录运行，目标端仅使用当前会话的内存卷。
function sample(name, verificationTypes, run, ...inputs) {
  const id = 'behavior/review-files-' + name
  const apis = Object.keys(verificationTypes)
  return {
    id, filename: id + '.cjs', category: 'behavior', mode: 'memory',
    modules: [...new Set(apis.map(key => key.split('.')[0]))],
    apis, verifiedApis: apis, verificationTypes,
    source: 'return await (' + run.toString() + ')(require, ...' + JSON.stringify(inputs) + ')',
  }
}

function paths(prefix, type, names) {
  return Object.fromEntries(names.trim().split(/\s+/).map(name => [
    prefix + (name.startsWith('[') ? '' : '.') + name, type,
  ]))
}

const namespaces = ['node:fs.promises', 'node:fs/promises']
const custom = '[Symbol.for("nodejs.util.promisify.custom")]'

async function operations(require, separate) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const io = separate ? require('node:fs/promises') : fs.promises
  const { promisify } = require('node:util')
  const root = await io.mkdtemp('records-')
  assert.match(root, /^records-.{6}$/)
  const folder = root + '/data'
  await io.mkdir(folder)
  const file = folder + '/value'
  const link = root + '/link'
  const alias = root + '/alias'
  const moved = root + '/moved'
  await io.writeFile(file, 'ab')
  await io.appendFile(file, 'cd')
  assert.equal(await io.readFile(file, 'utf8'), 'abcd')
  await io.truncate(file, 3)
  await io.link(file, alias)
  await io.rename(alias, moved)
  await assert.rejects(io.stat(alias), { code: 'ENOENT' })
  assert.equal((await io.stat(file)).ino, (await io.stat(moved)).ino)
  assert.equal(await io.readFile(moved, 'utf8'), 'abc')
  await io.symlink('data/value', link)
  assert.equal(await io.readlink(link), 'data/value')
  assert.equal(await io.realpath(link), await io.realpath(file))

  // 只在自建文件上写回原有权限和归属，不更换用户、组或权限位。
  const { mode, uid, gid } = await io.stat(file)
  await io.chmod(file, mode & 0o777)
  await io.lchmod(file, mode & 0o777)
  await io.chown(file, uid, gid)
  await io.lchown(file, uid, gid)
  const current = await io.stat(file)
  assert.deepEqual([current.mode, current.uid, current.gid], [mode, uid, gid])
  await io.utimes(file, 100, 101)
  await io.lutimes(link, 200, 201)
  const stat = await io.stat(file)
  assert.equal(stat.mtime.getTime(), 101000)
  assert.equal((await io.lstat(link)).mtime.getTime(), 201000)
  assert.equal(stat.ctime.getTime(), Math.round(stat.ctimeMs))
  assert.equal(stat.birthtime.getTime(), Math.round(stat.birthtimeMs))

  const open = io.opendir[promisify.custom]
  assert.equal(open, promisify(io.opendir))
  const dir = await open(folder)
  try {
    assert.equal((await dir.read()).name, 'value')
    assert.equal(await dir.read(), null)
  } finally {
    await dir.close()
  }
  await io.unlink(moved)
  await assert.rejects(io.stat(moved), { code: 'ENOENT' })
  assert.equal(await io.readFile(file, 'utf8'), 'abc')
  return 'ok'
}

async function entries(require) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const root = 'entries'
  fs.mkdirSync(root)
  fs.mkdirSync(root + '/folder')
  fs.writeFileSync(root + '/one.txt', 'x')
  fs.symlinkSync('one.txt', root + '/alias')
  const list = await new Promise((resolve, reject) => fs.glob('*.txt', { cwd: root },
    (error, values) => error ? reject(error) : resolve(values)))
  assert.deepEqual(list, ['one.txt'])
  const actual = fs.readdirSync(root, { withFileTypes: true })
  assert.equal(actual.find(item => item.name === 'folder').isDirectory(), true)
  assert.equal(actual.find(item => item.name === 'alias').isSymbolicLink(), true)
  // 公开的 Dirent 类型码可以检验特殊文件分类，无需创建块设备、字符设备或套接字。
  const dir = fs.opendirSync(root)
  try {
    const labels = ['File', 'Directory', 'SymbolicLink', 'FIFO', 'Socket', 'CharacterDevice', 'BlockDevice']
    const types = ['FILE', 'DIR', 'LINK', 'FIFO', 'SOCKET', 'CHAR', 'BLOCK']
    const input = types.flatMap(type => [type, fs.constants['UV_DIRENT_' + type]])
    assert.equal(dir.processReadResult(root, input), undefined)
    for (const [index, type] of types.entries()) {
      const item = dir.readSync()
      assert.ok(item instanceof fs.Dirent)
      assert.equal(item.name, type)
      assert.equal(item.parentPath, root)
      assert.deepEqual(labels.filter(label => item['is' + label]()), [labels[index]])
    }
  } finally {
    dir.closeSync()
  }
  return 'ok'
}

const tagNames = 'access copyFile cp glob open rename truncate rm rmdir mkdir readdir readlink symlink lstat stat statfs ' +
  'link unlink chmod lchmod lchown chown utimes lutimes realpath mkdtemp mkdtempDisposable writeFile appendFile readFile watch'

async function generators(require, separate, names) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const io = separate ? require('node:fs/promises') : fs.promises
  assert.equal(io.constants, fs.constants)
  for (const name of names) {
    const generator = name === 'glob' || name === 'watch'
    assert.equal(io[name][Symbol.toStringTag], generator ? 'AsyncGeneratorFunction' : 'AsyncFunction')
  }
  const root = 'generator'
  await io.mkdir(root)
  await io.writeFile(root + '/one.txt', 'abc')
  for (const name of ['glob', 'watch']) {
    const controller = new AbortController()
    // 系统可能补发目录自身或先前夹具的通知。只放行订阅成功后新建的文件。
    const iterator = () => name === 'glob' ? io.glob('*.txt', { cwd: root }) : io.watch(root, {
      signal: controller.signal, ignore: filename => filename !== 'watched.txt',
    })
    const active = iterator()
    const protocol = io[name].prototype
    assert.equal(Object.getPrototypeOf(active), protocol)
    assert.equal(active[Symbol.toStringTag], 'AsyncGenerator')
    assert.equal(active[Symbol.asyncIterator](), active)
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const first = active.next()
      if (name === 'watch') {
        if (process.platform === 'darwin') await new Promise(resolve => setTimeout(resolve, 60))
        await io.writeFile(root + '/watched.txt', 'new')
        assert.equal((await first).value.filename, 'watched.txt')
      } else assert.deepEqual(await first, { done: false, value: 'one.txt' })
      assert.deepEqual(await active.return(7), { done: true, value: 7 })
      assert.deepEqual(await active.next(), { done: true, value: undefined })
      const failure = new Error('stop')
      await assert.rejects(iterator().throw(failure), error => error === failure)
      const disposable = iterator()
      // 从该入口的公开原型获取释放方法，在同一入口新建的真实迭代器上调用。
      const dispose = protocol[Symbol.asyncDispose]
      assert.equal(disposable[Symbol.asyncDispose], dispose)
      assert.equal(await dispose.call(disposable), undefined)
      assert.equal((await disposable.next()).done, true)
    } finally {
      clearTimeout(timer)
      controller.abort()
      await active.return()
    }
  }
  return 'ok'
}

const portable = 'UV_FS_SYMLINK_DIR UV_FS_SYMLINK_JUNCTION O_RDONLY O_WRONLY O_RDWR UV_DIRENT_UNKNOWN UV_DIRENT_FILE ' +
  'UV_DIRENT_DIR UV_DIRENT_LINK UV_DIRENT_FIFO UV_DIRENT_SOCKET UV_DIRENT_CHAR UV_DIRENT_BLOCK S_IFMT S_IFREG S_IFDIR ' +
  'S_IFCHR S_IFBLK S_IFIFO S_IFLNK S_IFSOCK UV_FS_O_FILEMAP UV_FS_O_TEMPORARY UV_FS_O_SHORT_LIVED UV_FS_O_SEQUENTIAL ' +
  'UV_FS_O_RANDOM O_SYMLINK S_IRWXU S_IRUSR S_IWUSR S_IXUSR S_IRWXG S_IRGRP S_IWGRP S_IXGRP S_IRWXO S_IROTH S_IWOTH ' +
  'S_IXOTH F_OK R_OK W_OK X_OK UV_FS_COPYFILE_EXCL COPYFILE_EXCL UV_FS_COPYFILE_FICLONE COPYFILE_FICLONE ' +
  'UV_FS_COPYFILE_FICLONE_FORCE COPYFILE_FICLONE_FORCE'
const platform = 'O_CREAT O_EXCL O_NOCTTY O_TRUNC O_APPEND O_DIRECTORY O_NOFOLLOW O_SYNC O_DSYNC O_NONBLOCK'

function constants(require, keys, flags) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const constants = require('node:constants')
  assert.equal(fs.promises, require('node:fs/promises'))
  assert.equal(fs.constants, fs.promises.constants)
  for (const key of keys) {
    assert.ok(Number.isInteger(fs.constants[key]), key)
    assert.equal(fs.constants[key], constants[key], key)
  }
  // 平台打开标记只验证各端自身的数值关系，不要求 Android 与原生参考平台的值相同。
  for (const key of flags) assert.ok(Number.isInteger(fs.constants[key]) && fs.constants[key] > 0, key)
  for (const key of ['F_OK', 'R_OK', 'W_OK', 'X_OK']) assert.equal(fs[key], fs.constants[key])
  assert.equal(fs.constants.S_IRUSR | fs.constants.S_IWUSR | fs.constants.S_IXUSR, fs.constants.S_IRWXU)
  return 'ok'
}

export function fileReviewCases() {
  const cases = [
    ...eventCases(),
    ...staticCases(),
    ...instanceCases(),
    sample('constants', {
      ...paths('node:fs', 'value', 'F_OK R_OK W_OK X_OK constants promises'),
      ...paths('node:fs.constants', 'value', portable + ' ' + platform),
    }, constants, portable.split(' '), platform.split(' ')),
    sample('entries', {
      'node:fs.glob': 'call',
      'node:fs.Dir.prototype.processReadResult': 'call',
      ...paths('node:fs.Dirent.prototype', 'call', 'isDirectory isSymbolicLink isFIFO isSocket isCharacterDevice isBlockDevice'),
    }, entries),
  ]
  for (const [index, prefix] of namespaces.entries()) {
    const separate = index === 1
    const label = separate ? 'standalone' : 'namespace'
    cases.push(sample('operations-' + label, {
      ...paths(prefix, 'call', 'mkdtemp mkdir writeFile appendFile truncate link rename symlink readlink realpath ' +
        'chmod lchmod chown lchown utimes lutimes unlink'),
      [prefix + '.opendir' + custom]: 'call',
      ...paths('node:fs.Stats.prototype', 'getter', 'mtime ctime birthtime'),
    }, operations, separate))
    const types = { [prefix + '.constants']: 'value' }
    for (const name of tagNames.split(' ')) types[prefix + '.' + name + '[Symbol.toStringTag]'] = 'value'
    for (const name of ['glob', 'watch']) {
      const proto = prefix + '.' + name + '.prototype'
      types[proto] = 'value'
      Object.assign(types, paths(proto, 'call', 'next return [Symbol.asyncIterator] [Symbol.asyncDispose]'))
      types[proto + '.throw'] = 'error'
      types[proto + '[Symbol.toStringTag]'] = 'value'
    }
    cases.push(sample('generators-' + label, types, generators, separate, tagNames.split(' ')))
  }
  return cases
}

const streams = ['ReadStream', 'FileReadStream', 'WriteStream', 'FileWriteStream']

async function streamEvents(require, name) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const events = require('node:events')
  const Type = fs[name]
  const file = 'stream.txt'
  fs.writeFileSync(file, 'before')
  const log = name === 'Utf8Stream'
  const stream = log ? new Type({ dest: file, sync: true }) : new Type(file)
  try {
    await Type.once(stream, 'ready')
    assert.ok(stream instanceof Type)
    assert.ok(stream instanceof Type.EventEmitter)
    for (const key of ['usingDomains', 'captureRejectionSymbol', 'captureRejections', 'defaultMaxListeners',
      'kMaxEventTargetListeners', 'kMaxEventTargetListenersWarned']) assert.equal(Type[key], events[key])
    assert.equal(stream.setMaxListeners(19), stream)
    assert.equal(Type.getMaxListeners(stream), 19)
    Type.setMaxListeners(21, stream)
    assert.equal(stream.getMaxListeners(), 21)
    const notifications = []
    const event = Symbol('check')
    const report = item => notifications.push(item)
    const tail = () => report('tail')
    const first = () => report('first')
    const front = () => report('front')
    const second = () => report('second')
    const main = () => report('main')
    assert.equal(stream.on(event, main), stream)
    assert.equal(stream.addListener(event, tail), stream)
    assert.equal(stream.prependListener(event, front), stream)
    assert.equal(stream.once(event, second), stream)
    assert.equal(stream.prependOnceListener(event, first), stream)
    assert.ok(stream.eventNames().includes(event))
    assert.equal(Type.listenerCount(stream, event), 5)
    assert.equal(stream.listenerCount(event, first), 1)
    assert.deepEqual(stream.listeners(event), [first, front, main, tail, second])
    assert.deepEqual(Type.getEventListeners(stream, event), stream.listeners(event))
    assert.equal(stream.rawListeners(event)[0].listener, first)
    const queue = Type.on(stream, event)
    try {
      assert.equal(stream.emit(event, 'value'), true)
      assert.deepEqual((await queue.next()).value, ['value'])
    } finally {
      await queue.return()
    }
    assert.deepEqual(notifications, ['first', 'front', 'main', 'tail', 'second'])
    assert.equal(stream.off(event, main), stream)
    assert.equal(stream.removeListener(event, front), stream)
    assert.deepEqual(stream.listeners(event), [tail])
    const signal = new AbortController()
    const subscription = Type.addAbortListener(signal.signal, () => stream.removeAllListeners(event))
    signal.abort()
    subscription[Symbol.dispose]()
    assert.equal(stream.listenerCount(event), 0)

    const resource = new Type.EventEmitterAsyncResource({ name: 'Log' })
    try {
      const result = Type.once(resource, 'result')
      resource.emit('result', 17)
      assert.deepEqual(await result, [17])
    } finally {
      resource.emitDestroy()
    }
    const monitored = []
    const reason = new Error('observed')
    stream.once(Type.errorMonitor, e => monitored.push(e))
    stream.once('error', e => monitored.push(e))
    stream.emit('error', reason)
    assert.deepEqual(monitored, [reason, reason])
  } finally {
    const closed = events.once(stream, 'close')
    if (log) stream.destroy()
    else {
      const fd = stream.fd
      assert.equal(stream.open(), undefined)
      assert.equal(stream.fd, fd)
      stream.close()
    }
    await closed
  }
  // 已关闭的实例仍是对应的 EventEmitter。初始化时不借用其他接收者或重置活动文件句柄。
  assert.equal(Type.init.call(stream), undefined)
  assert.equal(stream.emit('after-close'), false)
  return 'ok'
}

async function utf8(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const fs = require('node:fs')
  const file = 'output.log'
  const next = 'rotated.log'
  const stream = new fs.Utf8Stream({ dest: file, minLength: 64, maxLength: 128, sync: true, append: false })
  await once(stream, 'ready')
  assert.equal(stream.mode, undefined)
  assert.equal(stream.file, file)
  assert.ok(Number.isInteger(stream.fd) && stream.fd >= 0)
  assert.equal(stream.minLength, 64)
  assert.equal(stream.maxLength, 128)
  assert.equal(stream.writing, false)
  assert.equal(stream.sync, true)
  assert.equal(stream.fsync, false)
  assert.equal(stream.append, false)
  assert.equal(stream.periodicFlush, 0)
  assert.equal(stream.contentMode, 'utf8')
  assert.equal(stream.mkdir, false)
  stream.write('first 中文')
  await new Promise((resolve, reject) => stream.flush(error => error ? reject(error) : resolve()))
  assert.equal(fs.readFileSync(file, 'utf8'), 'first 中文')
  const ready = once(stream, 'ready')
  stream.reopen(next)
  await ready
  assert.equal(stream.file, next)
  stream.write('second')
  const closed = once(stream, 'close')
  stream.end()
  await closed
  assert.equal(fs.readFileSync(next, 'utf8'), 'second')
  assert.equal(fs.readFileSync(file, 'utf8'), 'first 中文')
  assert.throws(() => stream.write('late'), { code: 'ERR_INVALID_STATE' })
  return 'ok'
}

function eventCases() {
  const cases = []
  for (const name of [...streams, 'Utf8Stream']) {
    const type = 'node:fs.' + name
    const proto = type + '.prototype'
    cases.push(sample('events-' + name, {
      [type]: 'constructor',
      ...paths(type, 'value', 'EventEmitter usingDomains captureRejectionSymbol captureRejections defaultMaxListeners ' +
        'kMaxEventTargetListeners kMaxEventTargetListenersWarned'),
      ...paths(type, 'call', 'init getEventListeners getMaxListeners setMaxListeners listenerCount'),
      ...paths(type, 'event', 'addAbortListener once on errorMonitor'),
      ...paths(type, 'constructor', 'EventEmitterAsyncResource'),
      ...paths(proto, 'event', 'emit addListener on prependListener once prependOnceListener'),
      ...paths(proto, 'call', 'removeListener off removeAllListeners listeners rawListeners listenerCount eventNames ' +
        'setMaxListeners getMaxListeners ' + (name === 'Utf8Stream' ? 'destroy' : 'open close')),
    }, streamEvents, name))
  }
  cases.push(sample('utf8', {
    ...paths('node:fs.Utf8Stream.prototype', 'call', 'write flush reopen end'),
    ...paths('node:fs.Utf8Stream.prototype', 'getter', 'mode file fd minLength maxLength writing sync fsync append periodicFlush contentMode mkdir'),
  }, utf8))
  return cases
}

// 从各个文件流构造器读取并调用继承的静态入口。静态转换器按 Node 约定返回普通流。
async function streamStatics(require, name) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const Type = fs[name]
  const reading = name.endsWith('ReadStream')
  const file = 'input'
  fs.writeFileSync(file, 'input')
  const stream = new Type(file)
  try {
    await Type.once(stream, 'ready')
    assert.equal(Type.isDestroyed(stream), false)
    assert.equal(Type.isDisturbed(stream), false)
    assert.equal(Type.isErrored(stream), false)
    assert.equal(Type.isReadable(stream), reading ? true : null)
    assert.equal(Type.isWritable(stream), reading ? null : true)
    const options = { highWaterMark: 7, objectMode: true }
    const state = reading ? new Type.ReadableState(options, stream, false) : new Type.WritableState(options, stream, false)
    assert.equal(state.highWaterMark, 7)
    assert.equal(state.objectMode, true)
    if (!reading) {
      assert.equal(Type[Symbol.hasInstance](stream), true)
      assert.equal(Type[Symbol.hasInstance]({}), false)
    }
    const controller = new AbortController()
    assert.equal(Type.addAbortSignal(controller.signal, stream), stream)
    const error = Type.once(stream, 'error')
    const closed = new Promise(resolve => stream.once('close', resolve))
    controller.abort()
    assert.equal((await error)[0].code, 'ABORT_ERR')
    await closed
    assert.equal(Type.isDestroyed(stream), true)
    assert.equal(Type.isErrored(stream), true)
  } finally {
    stream.destroy()
  }

  const original = Type.getDefaultHighWaterMark(true)
  try {
    Type.setDefaultHighWaterMark(true, 17)
    assert.equal(Type.getDefaultHighWaterMark(true), 17)
    const duplex = new Type.Duplex({ objectMode: true, read() { this.push(null) }, write(data, encoding, done) { done() } })
    assert.equal(duplex.readableHighWaterMark, 17)
    assert.equal(duplex.writableHighWaterMark, 17)
    duplex.destroy()
  } finally {
    Type.setDefaultHighWaterMark(true, original)
  }
  const source = new Type.Readable({ read() { this.push('abc'); this.push(null) } })
  const output = []
  const sink = new Type.Writable({ write(data, encoding, done) { output.push(data); done() } })
  const transform = new Type.Transform({
    transform(data, encoding, done) { done(null, data.toString().toUpperCase()) },
  })
  const combined = Type.compose(new Type.PassThrough(), transform)
  const complete = new Promise((resolve, reject) => Type.finished(sink, error => error ? reject(error) : resolve()))
  await new Promise((resolve, reject) => Type.pipeline(source, combined, sink, error => error ? reject(error) : resolve()))
  await complete
  assert.equal(Buffer.concat(output).toString(), 'ABC')
  assert.equal(Type.promises, require('node:stream/promises'))
  const [first, second] = Type.duplexPair()
  try {
    const payload = Type.once(second, 'data')
    first.write('hello')
    assert.equal((await payload)[0].toString(), 'hello')
  } finally {
    first.destroy()
    second.destroy()
  }
  const legacy = new Type.Stream()
  assert.ok(legacy instanceof Type.EventEmitter)
  const spare = new Type.PassThrough()
  const cancelled = Type.once(spare, 'error')
  const close = new Promise(resolve => spare.once('close', resolve))
  Type.destroy(spare)
  assert.equal((await cancelled)[0].code, 'ABORT_ERR')
  await close
  assert.equal(spare.destroyed, true)
  if (reading) {
    const wrapped = Type.wrap(legacy)
    legacy.emit('data', 'record')
    legacy.emit('end')
    assert.deepEqual(await wrapped.toArray(), ['record'])
    const standard = new Type.Stream()
    standard.readableObjectMode = false
    let closes = 0
    standard.close = () => { closes++ }
    const bytes = Type.wrap(standard)
    assert.equal(bytes.readableObjectMode, false)
    standard.emit('data', Buffer.from('standard'))
    standard.emit('end')
    assert.equal(Buffer.concat(await bytes.toArray()).toString(), 'standard')
    assert.equal(closes, 1)
    const web = Type.toWeb(Type.from([Buffer.from('abc')], { objectMode: false }))
    const converted = Type.fromWeb(web)
    assert.equal(Buffer.concat(await converted.toArray()).toString(), 'abc')
  } else {
    const chunks = []
    const writable = new Type.Writable({ write(data, encoding, done) { chunks.push(data); done() } })
    const converted = Type.fromWeb(Type.toWeb(writable))
    const done = Type.promises.finished(converted)
    converted.end('xyz')
    await done
    assert.equal(Buffer.concat(chunks).toString(), 'xyz')
  }
  return 'ok'
}

function staticCases() {
  return streams.map(name => {
    const type = 'node:fs.' + name
    const reading = name.endsWith('ReadStream')
    return sample('static-' + name, {
      ...paths(type, 'constructor', 'Stream Readable Writable Duplex Transform PassThrough ' +
        (reading ? 'ReadableState' : 'WritableState')),
      ...paths(type, 'call', 'isDestroyed isDisturbed isErrored isReadable isWritable addAbortSignal ' +
        'getDefaultHighWaterMark setDefaultHighWaterMark duplexPair compose pipeline finished fromWeb toWeb destroy ' +
        (reading ? 'from wrap' : '[Symbol.hasInstance]')),
      [type + '.promises']: 'value',
    }, streamStatics, name)
  })
}

async function readSide(require, name) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const Type = fs[name]
  const file = 'read.txt'
  fs.writeFileSync(file, 'abc')
  const input = new Type(file, { highWaterMark: 8 })
  assert.equal(input.pending, true)
  await Type.once(input, 'ready')
  assert.equal(input.pending, false)
  assert.equal(input.autoClose, true)
  input.autoClose = false
  assert.equal(input.autoClose, false)
  input.autoClose = true
  assert.equal(input.readable, true)
  assert.equal(input.readableLength, 0)
  assert.equal(input.readableFlowing, null)
  assert.equal(input.readableObjectMode, false)
  assert.equal(input.readableDidRead, false)
  assert.equal(input.readableHighWaterMark, 8)
  assert.equal(input.readableEncoding, null)
  assert.equal(input.pause(), input)
  assert.equal(input.isPaused(), true)
  assert.equal(input.push(Buffer.from('2')), true)
  assert.equal(input.unshift(Buffer.from('1')), true)
  assert.equal(input.readableBuffer.length, 2)
  assert.equal(input.readableLength, 2)
  assert.equal(input.read(2).toString(), '12')
  assert.equal(input.readableDidRead, true)
  assert.equal(input.setEncoding('utf8'), input)
  assert.equal(input.readableEncoding, 'utf8')
  const chunks = []
  const close = Type.once(input, 'close')
  input.on('data', text => chunks.push(text))
  assert.equal(input.resume(), input)
  await close
  assert.equal(chunks.join(''), 'abc')
  assert.equal(input.readableEnded, true)
  assert.equal(input.readableAborted, false)
  assert.equal(input.errored, null)
  assert.equal(input.closed, true)
  assert.equal(input.destroyed, true)

  const piped = new Type(file)
  const ignored = new Type.PassThrough()
  const target = new Type.PassThrough()
  const output = target.toArray()
  const ended = Type.once(piped, 'close')
  assert.equal(piped.pipe(ignored), ignored)
  assert.equal(piped.unpipe(ignored), piped)
  assert.equal(piped.pipe(target), target)
  assert.equal(Buffer.concat(await output).toString(), 'abc')
  await ended
  assert.equal(ignored.readableLength, 0)
  ignored.destroy()

  const wrapped = new Type(file)
  await Type.once(wrapped, 'ready')
  const legacy = new Type.Stream()
  assert.equal(wrapped.wrap(legacy), wrapped)
  legacy.emit('data', Buffer.from('legacy'))
  legacy.emit('end')
  assert.equal(Buffer.concat(await wrapped.toArray()).toString(), 'legacy')
  return 'ok'
}

async function writeSide(require, name) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const Type = fs[name]
  const file = 'write.txt'
  const stream = new Type(file, { highWaterMark: 2 })
  assert.equal(stream.pending, true)
  await Type.once(stream, 'ready')
  assert.equal(stream.pending, false)
  assert.equal(stream.autoClose, true)
  stream.autoClose = false
  assert.equal(stream.autoClose, false)
  stream.autoClose = true
  assert.equal(stream.writable, true)
  assert.equal(stream.writableObjectMode, false)
  assert.equal(stream.writableHighWaterMark, 2)
  assert.equal(stream.writableLength, 0)
  assert.equal(stream.writableCorked, 0)
  assert.equal(stream.setDefaultEncoding('hex'), stream)
  stream.cork()
  assert.equal(stream.writableCorked, 1)
  assert.equal(stream.write('6162'), false)
  assert.equal(stream.writableLength, 2)
  assert.equal(stream.writableNeedDrain, true)
  assert.equal(stream.writableBuffer.length, 1)
  assert.equal(stream.writableBuffer[0].chunk.toString(), 'ab')
  const drain = Type.once(stream, 'drain')
  stream.uncork()
  await drain
  assert.equal(stream.writableNeedDrain, false)
  const closed = Type.once(stream, 'close')
  assert.equal(stream.end('63'), stream)
  assert.equal(stream.writableEnded, true)
  await closed
  assert.equal(stream.writableFinished, true)
  assert.equal(stream.writableAborted, false)
  assert.equal(stream.closed, true)
  assert.equal(stream.destroyed, true)
  assert.equal(stream.errored, null)
  assert.equal(fs.readFileSync(file, 'utf8'), 'abc')
  const final = new Type(file, { flags: 'a' })
  const done = Type.once(final, 'close')
  assert.equal(final.destroySoon('d'), final)
  await done
  assert.equal(fs.readFileSync(file, 'utf8'), 'abcd')

  const sink = new Type(file, { flags: 'a' })
  const failure = Type.once(sink, 'error')
  const end = new Promise(resolve => sink.once('close', resolve))
  sink.pipe(new Type.PassThrough())
  assert.equal((await failure)[0].code, 'ERR_STREAM_CANNOT_PIPE')
  sink.destroy()
  await end
  return 'ok'
}

async function fileDisposal(require, name) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const Type = fs[name]
  const file = 'dispose.txt'
  fs.writeFileSync(file, 'abc')
  for (const method of ['destroy', 'reject', 'dispose']) {
    const stream = new Type(file)
    await Type.once(stream, 'ready')
    const closed = new Promise(resolve => stream.once('close', resolve))
    const errors = []
    stream.on('error', error => errors.push(error))
    const reason = new Error(method)
    if (method === 'destroy') assert.equal(stream.destroy(reason), stream)
    else if (method === 'reject') stream[Symbol.for('nodejs.rejection')](reason)
    else assert.equal(await stream[Symbol.asyncDispose](), undefined)
    await closed
    assert.equal(stream.closed, true)
    assert.equal(stream.destroyed, true)
    assert.equal(stream.fd, null)
    assert.equal(errors.length, 1)
    if (method === 'dispose') assert.equal(errors[0].code, 'ABORT_ERR')
    else assert.equal(errors[0], reason)
    assert.equal(stream.errored, errors[0])
  }
  return 'ok'
}

async function fileOperators(require, name) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const Type = fs[name]
  const file = 'operators.txt'
  fs.writeFileSync(file, 'abc')
  const source = () => new Type(file, { encoding: 'utf8', highWaterMark: 1 })
  const iterated = source()
  assert.throws(() => iterated[Symbol.for('Stream.toAsyncStreamable')](), { code: 'ERR_STREAM_ITER_MISSING_FLAG' })
  const manual = iterated.iterator({ destroyOnReturn: false })
  assert.deepEqual(await manual.next(), { value: 'a', done: false })
  await manual.return()
  assert.equal(iterated.destroyed, false)
  const rest = iterated[Symbol.asyncIterator]()
  const chunks = []
  for await (const text of rest) chunks.push(text)
  assert.equal(chunks.join(''), 'bc')
  assert.equal((await source().toArray()).join(''), 'abc')
  assert.equal((await source().map(text => text.toUpperCase()).toArray()).join(''), 'ABC')
  assert.equal((await source().flatMap(text => [text, '!']).toArray()).join(''), 'a!b!c!')
  assert.equal((await source().filter(text => text !== 'b').toArray()).join(''), 'ac')
  assert.equal((await source().drop(1).toArray()).join(''), 'bc')
  assert.equal((await source().take(2).toArray()).join(''), 'ab')
  assert.equal(await source().every(text => typeof text === 'string'), true)
  assert.equal(await source().some(text => text === 'c'), true)
  assert.equal(await source().find(text => text === 'b'), 'b')
  assert.equal(await source().reduce((total, text) => total + text, 'prefix:'), 'prefix:abc')
  const collected = []
  await source().forEach(text => collected.push(text))
  assert.equal(collected.join(''), 'abc')
  return 'ok'
}

function instanceCases() {
  const cases = []
  for (const name of streams) {
    const base = 'node:fs.' + name + '.prototype'
    const reading = name.endsWith('ReadStream')
    cases.push(sample('dispose-' + name,
      paths(base, 'call', 'destroy [Symbol.for("nodejs.rejection")] [Symbol.asyncDispose]'), fileDisposal, name))
    const getters = paths(base, 'getter', 'autoClose pending closed destroyed errored')
    if (reading) {
      cases.push(sample('read-' + name, {
        ...getters,
        ...paths(base, 'getter', 'readable readableDidRead readableAborted readableHighWaterMark readableBuffer ' +
          'readableFlowing readableLength readableObjectMode readableEncoding readableEnded'),
        ...paths(base, 'call', 'push unshift isPaused setEncoding read pipe unpipe resume pause wrap'),
      }, readSide, name))
      cases.push(sample('operators-' + name, {
        ...paths(base, 'call', 'iterator drop filter flatMap map take every forEach reduce toArray some find [Symbol.asyncIterator]'),
        [base + '[Symbol.for("Stream.toAsyncStreamable")]']: 'error',
      }, fileOperators, name))
    } else {
      cases.push(sample('write-' + name, {
        ...getters,
        ...paths(base, 'getter', 'writable writableFinished writableObjectMode writableBuffer writableEnded writableNeedDrain ' +
          'writableHighWaterMark writableCorked writableLength writableAborted'),
        ...paths(base, 'call', 'write cork uncork setDefaultEncoding end destroySoon'),
        [base + '.pipe']: 'error',
      }, writeSide, name))
    }
  }
  return cases
}
