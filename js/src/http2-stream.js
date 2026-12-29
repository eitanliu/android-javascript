import { FRAME, FLAGS } from './http2-frames'
import { h2Error, outgoingFields } from './http2-fields'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { sendFile } from './http2-files'

export function makeHttp2Streams(Duplex, api, fs) {
  const sent = new WeakMap()
  const streamState = new WeakMap()
  const timers = new WeakMap()

  // 会话与流共享 setTimeout 入口，计时器和监听器仍然各自独立。
  function clearTimer(owner) {
    clearTimeout(timers.get(owner))
    timers.delete(owner)
  }
  function refreshTimer(owner) {
    timers.get(owner)?.refresh()
  }
  function setStreamTimeout(ms, callback) {
    if (this.destroyed) return this
    this.timeout = ms
    if (typeof ms !== 'number') invalidArgumentType('msecs', 'of type number', ms)
    if (!Number.isFinite(ms) || ms < 0) {
      throw h2Error('ERR_OUT_OF_RANGE',
        'The value of "msecs" is out of range. It must be a non-negative finite number. Received ' + ms, RangeError)
    }
    if (ms > 0x7fffffff) {
      process.emitWarning(ms + ' does not fit into a 32-bit signed integer.\nTimer duration was truncated to 2147483647.',
        'TimeoutOverflowWarning')
      ms = 0x7fffffff
    }
    clearTimer(this)
    if (ms) {
      timers.set(this, setTimeout(() => this.emit('timeout'), ms).unref())
      if (streamState.has(this)) refreshTimer(this.session)
    }
    if (callback !== undefined) {
      if (typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
      if (ms) this.once('timeout', callback)
      else this.off('timeout', callback)
    }
    return this
  }

  function finishOutput(stream) {
    if (stream._localEnd) return
    if (stream._waitForTrailers) {
      sent.get(stream).ready = true
      process.nextTick(() => {
        if (!stream.destroyed && !stream.emit('wantTrailers')) stream.sendTrailers({})
      })
    } else {
      stream.session._writeFrame(FRAME.DATA, FLAGS.END_STREAM, stream.id)
      stream._localEnd = true
    }
  }
  // Node 24 保留优先级接口并按 DEP0194 提示一次，不再发送优先级帧或改变权重。
  let warned = false
  function warnPriority(message) {
    if (warned || process.noDeprecation) return
    warned = true
    process.emitWarning(message, 'DeprecationWarning', 'DEP0194')
  }
  const resetNames = new Map([
    'PROTOCOL_ERROR', 'INTERNAL_ERROR', 'FLOW_CONTROL_ERROR', 'SETTINGS_TIMEOUT', 'STREAM_CLOSED',
    'FRAME_SIZE_ERROR', 'REFUSED_STREAM', 'COMPRESSION_ERROR', 'CONNECT_ERROR', 'ENHANCE_YOUR_CALM',
    'INADEQUATE_SECURITY', 'HTTP_1_1_REQUIRED',
  ].map(name => [api.constants['NGHTTP2_' + name], 'NGHTTP2_' + name]))

  class Http2Stream extends Duplex {
    #session
    #rstCode = 0
    #aborted = false
    #credit = 0
    #readSize = 0
    #waiting
    #received = 0
    #expected
    #closing = false
    #writing = 0

    constructor(session, id, headers) {
      super({ allowHalfOpen: true, autoDestroy: false })
      this.#session = session
      streamState.set(this, { id, endAfterHeaders: false })
      sent.set(this, { headers })
      this._localEnd = false
      this._remoteEnd = false
      this._sendWindow = session._remote.initialWindowSize
      this._recvWindow = session._local.initialWindowSize
      this.once('finish', () => this._complete())
      this.once('end', () => this._complete())
    }

    get id() { return streamState.get(this).id }
    get endAfterHeaders() { return streamState.get(this).endAfterHeaders }
    get session() { return this.#session }
    get rstCode() { return this.#rstCode }
    get aborted() { return this.#aborted }
    get pending() { return this.id === undefined }
    get closed() { return this.#closing || this.destroyed || this._localEnd && this._remoteEnd }
    get headersSent() { return this.sentHeaders !== undefined }
    get sentHeaders() { return sent.get(this).headers }
    get sentTrailers() { return sent.get(this).trailers }
    get sentInfoHeaders() { return sent.get(this).information }
    get bufferSize() { return this.writableLength + this.#writing + (sent.get(this).file ? 1 : 0) }
    get state() {
      if (this.pending || this.destroyed) return {}
      const state = this._localEnd ? this._remoteEnd ? 7 : 5 : this._remoteEnd ? 6 : 2
      return {
        state, localClose: Number(this._localEnd), remoteClose: Number(this._remoteEnd),
        localWindowSize: this._recvWindow, weight: 16, sumDependencyWeight: 0,
      }
    }

    _ready() {
      this.emit('ready')
      const waiting = this.#waiting
      this.#waiting = undefined
      waiting?.resume()
    }
    _touch() {
      refreshTimer(this)
    }

    // 入站帧由连接驱动。Readable 预取时调用 _read 并不代表应用已消费字节。
    _read() {}
    read(size) {
      const chunk = super.read(size)
      if (chunk !== null) this.#readSize = 0
      else if (Number.isInteger(size) && size > 0) this.#readSize = size
      this.#releaseCredit()
      return chunk
    }
    #releaseCredit() {
      if (!this.#credit || this._remoteEnd || this.destroyed) return
      // setEncoding 后 readableLength 以字符计，只在解码缓冲排空后结算对应的字节。
      const consumed = this.readableEncoding && this.readableLength ? 0 : this.#credit - this.readableLength
      // 显式 read(n) 会等待凑齐 n 字节。若应用的请求大于协商窗口，只补足本次读取缺少的额度。
      const demand = this.#readSize - this.readableLength - this._recvWindow
      const bytes = Math.min(this.#credit, Math.max(consumed, demand))
      if (bytes > 0) {
        this.#credit -= bytes
        this.session._consume(this, bytes)
      }
    }
    _data(chunk, size) {
      this._touch()
      this.#received += chunk.length
      this.#credit += size
      if (chunk.length) this.push(chunk)
      // 流动模式可能直接派发 data 而不经过 read()，填充字节也不计入应用缓冲。
      this.#releaseCredit()
    }
    _expect(headers) {
      if (headers['content-length'] !== undefined && !this.headRequest && headers[':status'] !== 304) {
        this.#expected = Number(headers['content-length'])
      }
    }
    _endRemote() {
      if (this._remoteEnd) return
      if (this.#expected !== undefined && this.#expected !== this.#received) {
        this.close(1)
        return
      }
      this._remoteEnd = true
      this.push(null)
      if (!this.readableLength) this.read(0)
      this._complete()
    }

    _write(chunk, encoding, done) {
      if (this.pending) {
        this.#waiting = { resume: () => this._write(chunk, encoding, done), done }
        return
      }
      try {
        if (!this.headersSent) this.respond()
        if (this._localEnd) throw h2Error('ERR_HTTP2_STREAM_CLOSED', 'The stream is already closed')
        this._touch()
        this.#writing = chunk.length
        this.session._scheduleData(this, chunk, error => {
          this.#writing = 0
          done(error)
        })
      } catch (error) {
        this.#writing = 0
        done(error)
      }
    }
    _final(done) {
      if (this.pending) {
        this.#waiting = { resume: () => this._final(done), done }
        return
      }
      try {
        if (!this.headersSent) this.respond({}, { endStream: true })
        if (!sent.get(this).file) finishOutput(this)
        done()
      } catch (error) {
        done(error)
      }
    }
    sendTrailers(headers) {
      if (this.destroyed) throw h2Error('ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed')
      if (this.sentTrailers) throw h2Error('ERR_HTTP2_TRAILERS_ALREADY_SENT', 'Trailing headers have already been sent')
      if (!sent.get(this).ready) throw h2Error('ERR_HTTP2_TRAILERS_NOT_READY', 'Trailing headers are not ready')
      const fields = outgoingFields(headers, 'trailers', api.sensitiveHeaders, {}, this.session._strictFields)
      if (fields.pairs.length) this.session._headers(this.id, fields, true)
      else this.session._writeFrame(FRAME.DATA, FLAGS.END_STREAM, this.id)
      sent.get(this).trailers = fields.headers
      this._localEnd = true
      this._complete()
    }

    _complete() {
      if (this._localEnd && this.writableFinished && (this.#closing || this._remoteEnd && this.readableEnded)) {
        if (!this.#closing) this.setTimeout(0)
        this.destroy()
      }
    }
    close(code = 0, callback) {
      if (typeof code !== 'number') invalidArgumentType('code', 'of type number', code)
      if (!Number.isInteger(code) || code < 0 || code > 0xffffffff) {
        throw h2Error('ERR_OUT_OF_RANGE', 'Invalid HTTP/2 reset code', RangeError)
      }
      if (callback !== undefined && typeof callback !== 'function') {
        invalidArgumentType('callback', 'of type function', callback)
      }
      if (this.destroyed || this.#closing && !this._peerReset) return
      if (callback) this.once('close', callback)
      this.#closing = true
      this.setTimeout(0)
      this.removeAllListeners('timeout')
      this.#rstCode = code
      // 正常关闭必须排在已经调用 end() 提交的全部 DATA 帧之后。显式销毁、非零错误和对端复位无需等待。
      if (!code && !this._peerReset && this.writableEnded && !this.writableFinished) return
      const error = code && code !== 8 ? h2Error('ERR_HTTP2_STREAM_ERROR',
        'Stream closed with error code ' + (resetNames.get(code) ?? code)) : undefined
      this.destroy(error)
    }
    _destroy(error, done) {
      clearTimer(this)
      this.removeAllListeners('timeout')
      this.#writing = 0
      sent.get(this).file = false
      if (!this.writableEnded && !this.aborted) {
        this.#aborted = true
        this.emit('aborted')
      }
      if (error && !this.#rstCode) this.#rstCode = error.name === 'AbortError' ? 8 : 2
      this.session._retire(this, error)
      this.#session = undefined
      if (this.#waiting) process.nextTick(this.#waiting.done, error)
      this.#waiting = undefined
      done(error)
    }
  }

  function deprecated(options) {
    warnPriority('http2Stream.priority is longer supported after priority signalling was deprecated in RFC 9113')
    if (this.destroyed) throw h2Error('ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed')
  }
  constructorNames({ deprecated, setStreamTimeout })
  Http2Stream.prototype.setTimeout = setStreamTimeout
  Http2Stream.prototype.priority = deprecated

  class ClientHttp2Stream extends Http2Stream {}

  class ServerHttp2Stream extends Http2Stream {
    respondWithFile(path, headers, options) {
      this.#file(path, headers, options, true)
    }
    respondWithFD(fd, headers, options) {
      this.#file(fd, headers, options, false)
    }
    #file(source, headers, options, owned) {
      if (this.destroyed || this.closed) throw h2Error('ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed')
      if (this.headersSent) throw h2Error('ERR_HTTP2_HEADERS_SENT', 'Response has already been initiated.')
      const state = sent.get(this)
      sendFile(fs, this, source, headers, options, owned, (fields, trailers) => {
        this.respond(fields, { sendDate: false, waitForTrailers: trailers })
        // 立即结束应用写端，文件数据仍由会话窗口驱动，读完后才发送 END_STREAM。
        state.file = true
        this.end()
      }, () => {
        state.file = false
        finishOutput(this)
        this._complete()
      })
    }

    get pushAllowed() {
      return !this.destroyed && !this.session.closed && this.session._remote.enablePush && this.id % 2 === 1
    }
    pushStream(headers, options, callback) {
      if (typeof options === 'function') {
        callback = options
        options = {}
      }
      if (typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
      if (!this.pushAllowed) throw h2Error('ERR_HTTP2_PUSH_DISABLED', 'HTTP/2 client has disabled push streams')
      this.session._push(this, headers, options ?? {}, callback)
    }
    respond(headers = {}, options = {}) {
      if (this.destroyed) throw h2Error('ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed')
      if (this.headersSent) throw h2Error('ERR_HTTP2_HEADERS_SENT', 'Response has already been initiated.')
      const fields = outgoingFields(headers, 'response', api.sensitiveHeaders, {
        sendDate: options.sendDate !== false,
      }, this.session._strictFields)
      const status = fields.headers[':status']
      if (status < 200) throw h2Error('ERR_HTTP2_INFO_STATUS_NOT_ALLOWED', 'Informational status not allowed', RangeError)
      const empty = this.headRequest || status === 204 || status === 205 || status === 304
      this._waitForTrailers = !empty && !!options.waitForTrailers
      const end = empty || !!options.endStream
      this._localEnd = end && !this._waitForTrailers
      this.session._headers(this.id, fields, this._localEnd)
      sent.get(this).headers = fields.headers
      if (end && !this.writableEnded) this.end()
    }
    additionalHeaders(headers) {
      if (this.headersSent) throw h2Error('ERR_HTTP2_HEADERS_AFTER_RESPOND', 'Response has already been initiated.')
      const fields = outgoingFields(headers, 'response', api.sensitiveHeaders, {}, this.session._strictFields)
      if (fields.headers[':status'] >= 200) throw h2Error('ERR_HTTP2_INVALID_INFO_STATUS', 'Invalid informational status', RangeError)
      this.session._headers(this.id, fields, false)
      const state = sent.get(this)
      state.information ??= []
      state.information.push(fields.headers)
    }
  }

  constructorNames({ Http2Stream, ClientHttp2Stream, ServerHttp2Stream })
  return { ClientHttp2Stream, ServerHttp2Stream, streamState, warnPriority, setStreamTimeout, clearTimer, refreshTimer }
}
