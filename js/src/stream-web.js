function invalid(name, value = false) {
  throw Object.assign(new TypeError('Invalid ' + name), {
    code: value ? 'ERR_INVALID_ARG_VALUE' : 'ERR_INVALID_ARG_TYPE',
  })
}

function settings(options) {
  if (options === undefined) return {}
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('options')
  return options
}

// Node 端的 _read 和写回调分别控制何时向 Web 端取新块、交付下一次写入。
function fromWeb(Type, readable, writable, options) {
  const { highWaterMark, objectMode = false, encoding, decodeStrings = true, allowHalfOpen = false, signal } = settings(options)
  if (typeof objectMode !== 'boolean') invalid('options.objectMode')
  if (readable && encoding !== undefined && !Buffer.isEncoding(encoding)) invalid('options.encoding', true)
  if (writable && typeof decodeStrings !== 'boolean') invalid('options.decodeStrings')
  if (readable?.locked || writable?.locked) {
    throw Object.assign(new TypeError('Invalid state: ' + (readable?.locked ? 'ReadableStream' : 'WritableStream') + ' is locked'), {
      code: 'ERR_INVALID_STATE',
    })
  }
  const reader = readable?.getReader()
  const writer = writable?.getWriter()
  let ended = !reader
  let finished = !writer
  const config = {
    highWaterMark, objectMode, signal, allowHalfOpen,
    destroy(error, done) {
      const pending = []
      if (!ended) pending.push(reader.cancel(error))
      if (!finished) pending.push(error ? writer.abort(error) : writer.close())
      Promise.allSettled(pending).then(() => done(error))
    },
  }
  if (reader) {
    config.encoding = encoding
    config.read = function () {
      reader.read().then(({ value, done }) => {
        if (this.destroyed) return
        if (done) {
          ended = true
          this.push(null)
        } else {
          this.push(value)
        }
      }).catch(error => this.destroy(error))
    }
  }
  if (writer) {
    config.decodeStrings = decodeStrings
    config.write = (chunk, encoding, done) => {
      writer.write(chunk).then(() => done(), done)
    }
    config.final = done => {
      if (finished) done()
      else writer.close().then(() => done(), done)
    }
  }
  const node = new Type(config)
  reader?.closed.then(() => { ended = true }, error => {
    ended = true
    node.destroy(error)
  })
  writer?.closed.then(() => { finished = true }, error => {
    finished = true
    node.destroy(error)
  })
  return node
}

function readableToWeb(stream, node, options) {
  if (!node?._readableState) invalid('streamReadable')
  const { type, strategy } = settings(options)
  if (type !== undefined && type !== 'bytes') invalid('options.type', true)
  const highWaterMark = node.readableHighWaterMark
  const queue = type === 'bytes' ? { highWaterMark } : strategy ?? {
    highWaterMark,
    size: chunk => node.readableObjectMode ? 1 : chunk.byteLength ?? chunk.length ?? 1,
  }
  let cancelled = false
  return new ReadableStream({
    type,
    start(controller) {
      const forward = chunk => {
        if (cancelled) return
        // 字节流会转移底层缓冲区，不能把 Node 的共享缓冲区直接交给它。
        const copy = type === 'bytes' || (!node.readableObjectMode && Buffer.isBuffer(chunk))
        controller.enqueue(copy ? Uint8Array.from(chunk) : chunk)
        if (controller.desiredSize <= 0) node.pause()
      }
      const cleanup = stream.finished(node, { writable: false }, error => {
        node.off('data', forward)
        cleanup()
        if (cancelled) return
        if (error) controller.error(error)
        else {
          controller.close()
          controller.byobRequest?.respond(0)
        }
      })
      node.pause()
      node.on('data', forward)
    },
    pull() {
      node.resume()
    },
    cancel(reason) {
      cancelled = true
      node.destroy(reason)
    },
  }, queue)
}

function writableToWeb(stream, node) {
  if (typeof node?.write !== 'function' || typeof node.on !== 'function') invalid('streamWritable')
  if (node.destroyed || !stream.isWritable(node)) {
    const closed = new WritableStream()
    closed.close()
    return closed
  }
  let closing
  let waiting
  function drain() {
    waiting?.resolve()
    waiting = undefined
  }
  function write(chunk) {
    if (!node.writableObjectMode && chunk instanceof ArrayBuffer) chunk = new Uint8Array(chunk)
    if (node.write(chunk) || !node.writableNeedDrain) return
    return new Promise((resolve, reject) => {
      waiting = { resolve, reject }
      node.once('drain', drain)
    })
  }
  return new WritableStream({
    start(controller) {
      const cleanup = stream.finished(node, { readable: false }, error => {
        cleanup()
        node.off('drain', drain)
        if (error || !closing) {
          const reason = error ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
          waiting?.reject(reason)
          closing?.reject(reason)
          controller.error(reason)
        } else closing.resolve()
      })
    },
    write,
    close() {
      return new Promise((resolve, reject) => {
        closing = { resolve, reject }
        node.end()
      })
    },
    abort(reason) {
      node.destroy(reason)
    },
  }, {
    highWaterMark: node.writableHighWaterMark,
    size: chunk => node.writableObjectMode ? 1 : chunk?.byteLength ?? chunk?.length ?? 1,
  })
}

export function installWebAdapters(stream) {
  const { Readable, Writable, Duplex } = stream
  Readable.fromWeb = (source, options) => {
    if (!(source instanceof ReadableStream)) invalid('readableStream')
    return fromWeb(Readable, source, null, options)
  }
  Writable.fromWeb = (target, options) => {
    if (!(target instanceof WritableStream)) invalid('writableStream')
    return fromWeb(Writable, null, target, options)
  }
  Duplex.fromWeb = (pair, options) => {
    if (!(pair?.readable instanceof ReadableStream)) invalid('pair.readable')
    if (!(pair?.writable instanceof WritableStream)) invalid('pair.writable')
    return fromWeb(Duplex, pair.readable, pair.writable, options)
  }
  Readable.toWeb = (source, options) => readableToWeb(stream, source, options)
  Writable.toWeb = target => writableToWeb(stream, target)
  Duplex.toWeb = (duplex, options) => {
    if (!duplex?._readableState || !duplex?._writableState) invalid('duplex')
    return {
      readable: readableToWeb(stream, duplex, options),
      writable: writableToWeb(stream, duplex),
    }
  }
}
