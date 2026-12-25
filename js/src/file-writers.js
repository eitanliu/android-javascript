function invalid(name) {
  throw Object.assign(new TypeError('Invalid ' + name), { code: 'ERR_INVALID_ARG_TYPE' })
}

// 文件写入使用视图覆盖的原始字节。Buffer.from(typedArray) 会逐元素转换，不能用于多字节视图。
export function fileData(value) {
  if (typeof value === 'string' || Buffer.isBuffer(value)) return value
  if (!ArrayBuffer.isView(value)) invalid('data')
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
}

function settings(options) {
  if (typeof options === 'string') options = { encoding: options }
  if (options != null && typeof options !== 'object') invalid('options')
  const { encoding, flush, signal } = options ?? {}
  if (encoding && !Buffer.isEncoding(encoding)) {
    throw Object.assign(new TypeError('Invalid encoding'), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  if (flush !== undefined && typeof flush !== 'boolean') invalid('options.flush')
  if (signal !== undefined && typeof signal?.aborted !== 'boolean') invalid('options.signal')
  return options ?? {}
}

export function checkAbort(signal) {
  if (signal?.aborted) {
    throw Object.assign(new Error('The operation was aborted', { cause: signal.reason }), {
      name: 'AbortError', code: 'ABORT_ERR',
    })
  }
}

function iterable(data) {
  return typeof data !== 'string' && !ArrayBuffer.isView(data) &&
    (typeof data?.[Symbol.iterator] === 'function' || typeof data?.[Symbol.asyncIterator] === 'function')
}

async function writeChunk(handle, value, options) {
  checkAbort(options.signal)
  let bytes
  if (ArrayBuffer.isView(value)) bytes = fileData(value)
  else if (typeof value === 'string') bytes = Buffer.from(value, options.encoding)
  else if (value instanceof ArrayBuffer || Array.isArray(value)) bytes = Buffer.from(value)
  else invalid('chunk')
  let offset = 0
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset)
    if (!bytesWritten) throw new Error('No write progress')
    offset += bytesWritten
    checkAbort(options.signal)
  }
}

// 等前一块写完再取下一块，失败或取消时由 for-await 关闭迭代器。调用方传入的句柄始终由调用方关闭。
async function writeToHandle(handle, data, options) {
  checkAbort(options.signal)
  if (iterable(data)) {
    for await (const chunk of data) await writeChunk(handle, chunk, options)
  } else await writeChunk(handle, fileData(data), options)
  if (options.flush) await handle.sync()
}

export function attachFileWriters(fs, FileHandle) {
  const io = fs.promises
  for (const name of ['writeFile', 'appendFile']) {
    const flag = name === 'writeFile' ? 'w' : 'a'
    const byPath = io[name]
    io[name] = async (file, data, options) => {
      const opts = settings(options)
      checkAbort(opts.signal)
      if (file instanceof FileHandle) return writeToHandle(file, data, opts)
      const chunks = iterable(data)
      if (!chunks) data = fileData(data)
      if (!chunks && !opts.flush && !opts.signal) return byPath(file, data, options)
      const handle = await io.open(file, opts.flag ?? flag, opts.mode)
      try {
        await writeToHandle(handle, data, opts)
      } finally {
        await handle.close()
      }
    }
    const methods = {
      async [name](data, options) {
        await writeToHandle(this, data, settings(options))
      },
    }
    Object.defineProperty(FileHandle.prototype, name, { configurable: true, writable: true, value: methods[name] })
    const callback = fs[name]
    fs[name] = (file, data, ...args) => callback(file, fileData(data), ...args)
    // 内存卷提供直接同步入口，宿主文件的同步调用由 host-sync 做同一校验。
    const sync = fs[name + 'Sync']
    if (sync) fs[name + 'Sync'] = (file, data, ...args) => sync(file, fileData(data), ...args)
  }
}
