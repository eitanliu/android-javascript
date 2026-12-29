import { inspect } from 'node-inspect-extracted'
import { handleDescriptor, retainHandle } from './file-handle-state'
import { invalidArgumentType } from './platform-operations'
import { h2Error } from './http2-fields'

function optionsFor(value) {
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) {
    invalidArgumentType('options', 'of type object', value)
  }
  const options = { ...value }
  for (const name of ['offset', 'length', 'statCheck']) {
    const entry = options[name]
    if (entry !== undefined && typeof entry !== (name === 'statCheck' ? 'function' : 'number')) {
      throw h2Error('ERR_INVALID_ARG_VALUE', "The property 'options." + name + "' is invalid. Received " + inspect(entry), TypeError)
    }
  }
  return options
}

function responseFields(stream, input, options) {
  if (input !== undefined && (!input || typeof input !== 'object')) {
    invalidArgumentType('headers', 'of type object', input)
  }
  const headers = Object.assign(Object.create(null), input)
  const status = headers[':status'] = Number(headers[':status']) | 0 || 200
  if (status < 200 || status > 599) {
    throw h2Error('ERR_HTTP2_STATUS_INVALID', 'Invalid status code: ' + status, RangeError)
  }
  if (stream.headRequest || [204, 205, 304].includes(status)) {
    throw h2Error('ERR_HTTP2_PAYLOAD_FORBIDDEN', 'Responses with ' + status + ' status must not have a payload')
  }
  if (headers.date == null && (options.sendDate ?? true)) headers.date = new Date().toUTCString()
  return headers
}

function invoke(fs, name, ...args) {
  return new Promise((resolve, reject) => {
    fs[name](...args, (error, result) => error ? reject(error) : resolve(result))
  })
}

// 每轮只读一个块。上一块全部进入 HTTP/2 发送窗口后才继续，复位和销毁时不再提交新读取。
async function transfer(fs, stream, fd, range) {
  let offset = Math.trunc(range.offset)
  let left = Math.trunc(range.length)
  while (!stream.destroyed && !stream.closed && left !== 0) {
    const size = left < 0 ? 65536 : Math.min(65536, left)
    const bytes = Buffer.allocUnsafe(size)
    const count = await invoke(fs, 'read', fd, bytes, 0, size, offset < 0 ? null : offset)
    if (!count || stream.destroyed || stream.closed) break
    if (offset >= 0) offset += count
    if (left > 0) left -= count
    stream._touch()
    await new Promise((resolve, reject) => {
      stream.session._scheduleData(stream, bytes.subarray(0, count), error => error ? reject(error) : resolve())
    })
  }
}

// 路径和数字描述符始终交由同一会话的 fs 校验。路径方式负责关闭，调用者提供的句柄仅在传输期间保留。
export function sendFile(fs, stream, source, input, settings, owned, start, finish) {
  const options = optionsFor(settings)
  let fd
  if (!owned) {
    fd = typeof source === 'number' ? source : handleDescriptor(source)
    if (fd === undefined) invalidArgumentType('fd', 'of type number or an instance of FileHandle', source)
  }
  stream.ownsFd = owned
  const headers = responseFields(stream, input, options)
  const range = { offset: options.offset ?? 0, length: options.length ?? -1 }
  let started = false
  function begin() {
    start(headers, options.waitForTrailers)
    started = true
  }
  async function run(descriptor) {
    const release = !owned && typeof source === 'object' ? retainHandle(source) : undefined
    try {
      if (stream.destroyed || stream.closed) return
      if (!owned && !options.statCheck) begin()
      const stat = await invoke(fs, 'fstat', descriptor)
      if (stream.destroyed || stream.closed) return
      if (!stat.isFile()) {
        if (stat.isDirectory()) throw h2Error('ERR_HTTP2_SEND_FILE', 'Directories cannot be sent')
        throw h2Error('ERR_HTTP2_SEND_FILE_NOSEEK', 'Offset or length can only be specified for regular files')
      }
      if (!started) {
        if (options.statCheck) {
          const proceed = owned ? options.statCheck.call(stream, stat, headers)
            : options.statCheck.call(stream, stat, headers, range)
          if (proceed === false || stream.headersSent || stream.destroyed || stream.closed) return
        }
        if (owned) {
          const available = Math.max(0, stat.size - range.offset)
          range.length = range.length < 0 ? available : Math.min(available, range.length)
          headers['content-length'] = range.length
        }
        begin()
      }
      await transfer(fs, stream, descriptor, range)
    } finally {
      if (owned) await invoke(fs, 'close', descriptor)
      else release?.()
    }
    if (started && !stream.destroyed && !stream.closed) finish()
  }
  function failure(error) {
    if (stream.destroyed || stream.closed) return
    if (started) return stream.close(2)
    if (owned && typeof options.onError === 'function') {
      const { onError } = options
      if (error.code === 'EISDIR') error = h2Error('ERR_HTTP2_SEND_FILE', 'Directories cannot be sent')
      try {
        onError(error)
      } catch (failure) {
        stream.destroy(failure)
      }
    } else stream.destroy(error)
  }
  if (owned) {
    fs.open(source, 'r', (error, descriptor) => {
      if (error) failure(error)
      else run(descriptor).catch(failure)
    })
  } else run(fd).catch(failure)
}
