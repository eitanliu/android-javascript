// 编号仅用于当前脚本进程的逻辑流。Worker 没有独立的标准描述符，不能借用父会话或宿主的句柄。
let owner
const commandOutputs = new WeakMap()

export function bindStandardOutput(process) {
  owner = process
}

export function standardStream(fd, stream, command = false) {
  stream.fd = fd
  if (command) commandOutputs.set(stream, { write: stream.write, uncork: stream.uncork })
  return stream
}

export function pendingStandardOutput(stream) {
  const delivery = commandOutputs.get(stream)
  if (delivery?.pending) {
    for (let count = stream.writableCorked; count > 0; count--) delivery.uncork.call(stream)
    return delivery.pending
  }
}

export function isStandardOutput(name, fd) {
  return (name === 'write' || name === 'writev') && (fd === 1 || fd === 2)
}

function copy(view, offset = 0, length = view.byteLength) {
  return Buffer.from(new Uint8Array(view.buffer, view.byteOffset + offset, length))
}

// 同步写返回已经交给 Writable 的字节数。异步写等待同一条管道确认，不让视图之外的字节进入输出。
export function writeOutput(name, args, callback) {
  const [fd, data, offset, length] = args
  const position = name === 'writev' || typeof data === 'string' ? offset : args[4]
  const bytes = name === 'writev' ? Buffer.concat(data.map(view => copy(view))) :
    typeof data === 'string' ? Buffer.from(data, typeof length === 'string' && Buffer.isEncoding(length) ? length : 'utf8')
      : copy(data, offset, length)
  const output = fd === 1 ? owner?.stdout : owner?.stderr
  function fail(code, errno, reason) {
    const error = Object.assign(new Error(code + ': ' + reason + ', write'), { code, errno, syscall: 'write' })
    if (!callback) throw error
    setImmediate(callback, error, 0, data)
  }
  if (!output) return fail('EBADF', -9, 'bad file descriptor')
  if (typeof position === 'number' && position >= 0) return fail('ESPIPE', -29, 'invalid seek')
  if (output.destroyed || output.writableEnded) return fail('EPIPE', -32, 'broken pipe')
  if (!callback) {
    if (!bytes.length) return 0
    const delivery = commandOutputs.get(output)
    if (!delivery || delivery.write !== output.write) output.write(bytes)
    else {
      const receipt = Promise.withResolvers()
      delivery.pending = receipt.promise
      const acknowledge = () => {
        if (delivery.pending === receipt.promise) delivery.pending = undefined
        receipt.resolve()
      }
      try {
        output.write(bytes, acknowledge)
      } catch (error) {
        acknowledge()
        throw error
      }
    }
    return bytes.length
  }
  if (!bytes.length) {
    process.nextTick(callback, null, 0, data)
    return
  }
  output.write(bytes, error => setImmediate(callback, error ?? null, error ? 0 : bytes.length, data))
}
