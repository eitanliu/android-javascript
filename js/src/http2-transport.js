import { Stream } from '@jspm/core/nodelibs/stream'
import EventEmitter from './events'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { PREFACE, FRAME, FLAGS, frame, FrameDecoder, HeaderCodec, headersFrames } from './http2-frames'
import { h2Error, incomingFields, outgoingFields } from './http2-fields'
import { makeHttp2Streams } from './http2-stream'
import { altService, originFields, parseOrigins } from './http2-origins'
import { validateSettings } from './http2-settings'
import { sessionTiming } from './http2-timing'

const bound = new WeakSet()
const maximumWindow = 0x7fffffff
const initialWindow = 65535
const noPayload = new Set(['DELETE', 'GET', 'HEAD'])
const invalidSession = () => h2Error('ERR_HTTP2_INVALID_SESSION', 'The session has been destroyed')

function protocolError(message, errno = 1) {
  return Object.assign(h2Error('ERR_HTTP2_ERROR', message), { errno })
}

function uint32(value) {
  const bytes = Buffer.allocUnsafe(4)
  bytes.writeUInt32BE(value)
  return bytes
}

function integer(name, value, min, max) {
  if (typeof value !== 'number') invalidArgumentType(name, 'of type number', value)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw h2Error('ERR_OUT_OF_RANGE', 'Invalid ' + name, RangeError)
  }
}

function settingsObject(options) {
  if (options === undefined) return {}
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    invalidArgumentType('options', 'of type object', options)
  }
  return options
}

function sessionOptions(options) {
  const settings = settingsObject(options)
  if (settings.strictSingleValueFields !== undefined && typeof settings.strictSingleValueFields !== 'boolean') {
    invalidArgumentType('options.strictSingleValueFields', 'of type boolean', settings.strictSingleValueFields)
  }
  return settings
}

function sessionSocket(socket) {
  return new Proxy(socket, {
    get(target, key) {
      if (['write', 'read', 'end', 'pause', 'resume', 'destroy', 'emit'].includes(key)) {
        throw h2Error('ERR_HTTP2_NO_SOCKET_MANIPULATION', 'HTTP/2 sockets should not be directly manipulated')
      }
      const value = target[key]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

// 每条物理连接只绑定一个会话。网络访问、证书策略和监听权限沿用现有 net / tls 实现。
export function createHttp2Transport(net, tls, api, fs) {
  const {
    ClientHttp2Stream, ServerHttp2Stream, streamState, warnPriority, setStreamTimeout, clearTimer, refreshTimer,
  } = makeHttp2Streams(Stream.Duplex, api, fs)
  const defaults = {
    ...api.getDefaultSettings(), maxHeaderSize: 0xffffffff, maxHeaderListSize: 0xffffffff,
  }

  class Http2Session extends EventEmitter {
    #socket
    #view
    #decoder
    #codec = new HeaderCodec()
    #streams = new Map()
    #pending = []
    #outgoing = new Map()
    #acks = []
    #localSnapshot
    #remoteSnapshot
    #pings = []
    #blocked = false
    #negotiated = false
    #next
    #last = 0
    #sendWindow = initialWindow
    #recvWindow = initialWindow
    #limit = initialWindow
    #ending = false
    #sentGoaway = false
    #type
    #connecting = true
    #closed = false
    #destroyed = false
    #encrypted
    #alpnProtocol
    #serial = 0
    #origins
    #originLimit
    #timing

    constructor(type, socket, options, target) {
      super()
      if (bound.has(socket)) throw h2Error('ERR_HTTP2_SOCKET_BOUND', 'The socket is already bound to an HTTP/2 session')
      if (!socket || typeof socket.write !== 'function' || typeof socket.on !== 'function') {
        invalidArgumentType('socket', 'an instance of Duplex', socket)
      }
      bound.add(socket)
      this.#socket = socket
      this.#type = type
      this.#next = type ? 1 : 2
      this._target = target
      this.#originLimit = options.maxOriginSetSize ?? 128
      this._strictFields = options.strictSingleValueFields ?? true
      this._local = { ...defaults }
      this._remote = { ...defaults }
      this.goawayCode = 0
      this.goawayLastStreamID = 0
      this.#decoder = new FrameDecoder(message => this.#receive(message), {
        preface: type === 0, onFrame: () => this.#timing?.frameReceived(),
      })
      socket.on('error', error => this.destroy(error))
      socket.once('close', () => this.#shutdown())
      socket.on('drain', () => {
        this.#blocked = false
        this.#pump()
      })
      const start = () => {
        if (this.destroyed) return
        this.#encrypted = !!socket.encrypted
        if (this.encrypted && socket.alpnProtocol !== 'h2' || target?.scheme === 'https' && !this.encrypted) {
          this.destroy(h2Error('ERR_HTTP2_ERROR', 'HTTP/2 requires an h2 ALPN negotiation'))
          return
        }
        this.#alpnProtocol = this.encrypted ? 'h2' : 'h2c'
        this.#connecting = false
        this.#timing = sessionTiming(type ? 'client' : 'server')
        if (type) this.#send(PREFACE)
        this.settings(options.settings ?? {})
        if (!type && Array.isArray(options.origins)) this.origin(...options.origins)
        // 保持收到的数据片段顺序，也避免同步 Duplex 在一次写入中重入解码器。
        socket.on('data', data => queueMicrotask(() => {
          if (this.destroyed) return
          try {
            this.#timing?.received(data.byteLength)
            this.#decoder.push(data)
          } catch (error) {
            this.destroy(error, error.errno ?? 1)
          }
        }))
        socket.once('end', () => queueMicrotask(() => {
          if (this.destroyed) return
          try {
            this.#decoder.end()
            this.#shutdown()
          } catch (error) {
            this.destroy(error, error.errno ?? 1)
          }
        }))
        socket.resume()
        process.nextTick(() => {
          if (this.destroyed) return
          this.emit('connect', this, socket)
          this.#activate()
        })
      }
      if (socket.connecting || socket.secureConnecting) {
        socket.once(socket.encrypted ? 'secureConnect' : 'connect', start)
      } else start()
    }

    get type() { return this.#type }
    get connecting() { return this.#connecting }
    get closed() { return this.#closed }
    get destroyed() { return this.#destroyed }
    get encrypted() { return this.#encrypted }
    get alpnProtocol() { return this.#alpnProtocol }
    get socket() {
      if (!this.destroyed) return this.#view ??= sessionSocket(this.#socket)
    }
    get pendingSettingsAck() { return this.#acks.length > 0 }
    get originSet() {
      if (this.encrypted && !this.destroyed) return [...this.#originSet()]
    }
    #originSet() {
      if (!this.#origins) {
        const { servername, remoteFamily, remoteAddress, remotePort } = this.#socket
        const host = servername || (remoteFamily === 'IPv6' ? '[' + remoteAddress + ']' : remoteAddress)
        const port = remotePort == null ? '' : ':' + remotePort
        this.#origins = new Set([new URL('https://' + host + port).origin])
      }
      return this.#origins
    }
    // 公开快照在下一次对应设置生效前保持对象身份，与协议内部维护的窗口和设置分开。
    get localSettings() {
      if (this.#localSnapshot) return this.#localSnapshot
      if (this.connecting || this.destroyed) return {}
      return this.#localSnapshot = { ...this._local }
    }
    get remoteSettings() {
      if (this.connecting || this.destroyed) return {}
      return this.#remoteSnapshot ??= { ...this._remote }
    }
    get state() {
      if (this.connecting || this.destroyed) return {}
      return {
        effectiveLocalWindowSize: this.#limit, effectiveRecvDataLength: this.#limit - this.#recvWindow,
        nextStreamID: this.#next, localWindowSize: this.#recvWindow, lastProcStreamID: this.#last,
        remoteWindowSize: this.#sendWindow, outboundQueueSize: this.#outgoing.size,
      }
    }
    ref() { this.#socket.ref?.() }
    unref() { this.#socket.unref?.() }
    setNextStreamID(id) {
      if (this.destroyed) throw invalidSession()
      integer('id', id, 1, maximumWindow)
      if (id >= this.#next && id % 2 === this.type) this.#next = id
    }
    setLocalWindowSize(size) {
      if (this.destroyed) throw invalidSession()
      integer('windowSize', size, 0, maximumWindow)
      this.#limit = size
      this._consume(null, 0)
    }

    #send(data) {
      if (this.destroyed || this.#ending) return
      refreshTimer(this)
      if (!this.#socket.write(data)) this.#blocked = true
      this.#timing?.sent(data)
    }
    _writeFrame(type, flags, id, payload) {
      if (type === FRAME.ALTSVC && id && !this.#streams.has(id)) return
      this.#send(frame(type, flags, id, payload))
    }
    _headers(id, fields, endStream, promisedStreamId) {
      const block = this.#codec.encode(fields.pairs, fields.sensitive)
      this.#send(headersFrames(id, block, { endStream, promisedStreamId, maxFrameSize: this._remote.maxFrameSize }))
    }

    // 会话和流均有可变发送窗口。每轮每条流只发一个帧，避免一次大写入独占整个连接。
    _scheduleData(stream, data, done) {
      if (!data.length) return done()
      this.#outgoing.set(stream, { data, done, offset: 0 })
      this.#pump()
    }
    #pump() {
      while (!this.destroyed && !this.#blocked && this.#sendWindow > 0 && this.#outgoing.size) {
        let advanced = false
        for (const [stream, item] of this.#outgoing) {
          if (this.#blocked || this.#sendWindow === 0) break
          const size = Math.min(this.#sendWindow, stream._sendWindow, this._remote.maxFrameSize,
            item.data.length - item.offset)
          if (size <= 0) continue
          advanced = true
          this.#sendWindow -= size
          stream._sendWindow -= size
          const start = item.offset
          item.offset += size
          this._writeFrame(FRAME.DATA, 0, stream.id, item.data.subarray(start, item.offset))
          if (item.offset === item.data.length) {
            this.#outgoing.delete(stream)
            process.nextTick(item.done)
          }
        }
        if (!advanced) break
      }
    }
    _consume(stream, bytes) {
      if (this.destroyed) return
      if (stream) {
        stream._recvWindow += bytes
        if (bytes) this._writeFrame(FRAME.WINDOW_UPDATE, 0, stream.id, uint32(bytes))
      } else {
        const delta = this.#limit - this.#recvWindow
        if (delta > 0) {
          this.#recvWindow += delta
          this._writeFrame(FRAME.WINDOW_UPDATE, 0, 0, uint32(delta))
        }
      }
    }

    #apply(settings, local) {
      const destination = local ? this._local : this._remote
      if (settings.headerTableSize !== undefined) {
        if (local) this.#codec.setDecoderTableSize(settings.headerTableSize)
        else this.#codec.setEncoderTableSize(settings.headerTableSize)
      }
      if (local && settings.maxFrameSize !== undefined) this.#decoder.maxFrameSize = settings.maxFrameSize
      if (settings.initialWindowSize !== undefined) {
        const delta = settings.initialWindowSize - destination.initialWindowSize
        for (const stream of this.#streams.values()) {
          if (local) stream._recvWindow += delta
          else {
            stream._sendWindow += delta
            if (stream._sendWindow > maximumWindow) throw protocolError('Stream flow control window overflow', 3)
          }
        }
      }
      Object.assign(destination, settings)
      if (local) this.#localSnapshot = undefined
      else this.#remoteSnapshot = undefined
    }
    settings(values, callback) {
      if (this.destroyed) throw invalidSession()
      const payload = api.getPackedSettings(values)
      if (callback !== undefined && typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
      if (this.connecting) {
        this.once('connect', () => this.settings(values, callback))
        return
      }
      const fields = api.getUnpackedSettings(payload, { validate: true })
      // 旧压缩表和窗口下已在途的帧仍然有效。对端确认后才切换本地解码限制。
      this.#acks.push({ fields, callback, start: performance.now() })
      this._writeFrame(FRAME.SETTINGS, 0, 0, payload)
    }
    ping(payload, callback) {
      if (this.destroyed) throw invalidSession()
      if (typeof payload === 'function') {
        callback = payload
        payload = undefined
      }
      if (typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
      if (payload === undefined) payload = Buffer.concat([uint32(0), uint32(++this.#serial)])
      if (!ArrayBuffer.isView(payload)) invalidArgumentType('payload', 'an instance of TypedArray', payload)
      if (payload.byteLength !== 8) throw h2Error('ERR_HTTP2_PING_LENGTH', 'HTTP2 ping payload must be 8 bytes', RangeError)
      if (this.connecting || this.closed) {
        process.nextTick(callback, h2Error('ERR_HTTP2_PING_CANCEL', 'HTTP2 ping cancelled'), 0, payload)
        return
      }
      const bytes = Buffer.from(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength))
      this.#pings.push({ bytes, callback, start: performance.now() })
      this._writeFrame(FRAME.PING, 0, 0, bytes)
      return true
    }
    #settings(flags, payload) {
      if (flags & FLAGS.ACK) {
        if (payload.length) throw protocolError('Unexpected SETTINGS acknowledgement payload', 6)
        const ack = this.#acks.shift()
        if (!ack) throw protocolError('Unexpected SETTINGS acknowledgement')
        this.#apply(ack.fields, true)
        const settings = this.localSettings
        ack.callback?.(null, settings, performance.now() - ack.start)
        this.emit('localSettings', settings)
        return
      }
      if (payload.length % 6) throw protocolError('Invalid SETTINGS length', 6)
      for (let i = 0; i < payload.length; i += 6) {
        const id = payload.readUInt16BE(i)
        const value = payload.readUInt32BE(i + 2)
        if ((id === 2 || id === 8) && value > 1) throw protocolError('Invalid boolean setting')
        if (id === 4 && value > maximumWindow) throw protocolError('Invalid initial window', 3)
      }
      this.#apply(api.getUnpackedSettings(payload, { validate: true }), false)
      this._writeFrame(FRAME.SETTINGS, FLAGS.ACK, 0)
      this.emit('remoteSettings', this.remoteSettings)
      this.#activate()
      this.#pump()
    }

    #receive(message) {
      refreshTimer(this)
      const { type, flags, payload, streamId: id } = message
      if (!this.#negotiated) {
        if (type !== FRAME.SETTINGS || flags & FLAGS.ACK) throw protocolError('Expected initial SETTINGS')
        this.#negotiated = true
      }
      const stream = this.#streams.get(id)
      switch (type) {
        case FRAME.SETTINGS:
          this.#settings(flags, payload)
          break
        case FRAME.PING:
          if (flags & FLAGS.ACK) {
            const index = this.#pings.findIndex(item => item.bytes.equals(payload))
            if (index !== -1) {
              const [ping] = this.#pings.splice(index, 1)
              const duration = performance.now() - ping.start
              this.#timing?.ping(duration)
              ping.callback(null, duration, payload)
            }
          } else {
            this._writeFrame(FRAME.PING, FLAGS.ACK, 0, payload)
            this.emit('ping', payload)
          }
          break
        case FRAME.HEADERS:
        case FRAME.PUSH_PROMISE:
          this.#receiveHeaders(message, stream)
          break
        case FRAME.DATA: {
          const size = message.flowLength
          this.#recvWindow -= size
          if (this.#recvWindow < 0) throw protocolError('Connection flow control window exceeded', 3)
          this._consume(null, size)
          if (!stream) {
            if (this.#idle(id)) throw protocolError('DATA on idle stream')
            this._writeFrame(FRAME.RST_STREAM, 0, id, uint32(5))
          } else if (stream._remoteEnd || this.type && !stream._response) {
            stream.close(5)
          } else {
            stream._recvWindow -= size
            if (stream._recvWindow < 0) stream.close(3)
            else {
              this.#timing?.data(id, payload.length)
              stream._data(payload, size)
              if (flags & FLAGS.END_STREAM) stream._endRemote()
            }
          }
          break
        }
        case FRAME.WINDOW_UPDATE: {
          const credit = payload.readUInt32BE(0) & maximumWindow
          if (id === 0) {
            if (!credit) throw protocolError('Empty connection window update')
            this.#sendWindow += credit
            if (this.#sendWindow > maximumWindow) throw protocolError('Connection window overflow', 3)
          } else if (stream) {
            if (!credit) stream.close(1)
            else if ((stream._sendWindow += credit) > maximumWindow) stream.close(3)
          } else if (this.#idle(id)) throw protocolError('WINDOW_UPDATE on idle stream')
          this.#pump()
          break
        }
        case FRAME.RST_STREAM:
          if (stream) {
            stream._peerReset = true
            stream.close(payload.readUInt32BE(0))
          } else if (this.#idle(id)) throw protocolError('RST_STREAM on idle stream')
          break
        case FRAME.PRIORITY:
          // 与锁定版本的 nghttp2 一致，保留帧边界校验，不再交付旧优先级通知。
          break
        case FRAME.ALTSVC: {
          if (!this.type || payload.length < 2 || id && !stream) break
          const offset = payload.readUInt16BE(0) + 2
          if (offset >= payload.length || (id ? offset !== 2 : offset === 2)) break
          this.emit('altsvc', payload.toString('latin1', offset), payload.toString('latin1', 2, offset), id)
          break
        }
        case FRAME.ORIGIN: {
          // 明文连接忽略 ORIGIN。收到的来源只用于会话查询，不扩大网络授权。
          if (!this.type || !this.encrypted || id || flags & 0x0f) break
          const origins = parseOrigins(payload)
          if (!origins) break
          const known = this.#originSet()
          for (const origin of origins) {
            if (known.size >= this.#originLimit) {
              this.destroy(h2Error('ERR_HTTP2_TOO_MANY_ORIGINS',
                'The server sent more ORIGIN frames than the allowed number of ' + this.#originLimit))
              return
            }
            known.add(origin)
          }
          this.emit('origin', origins)
          break
        }
        case FRAME.GOAWAY:
          this.goawayLastStreamID = payload.readUInt32BE(0) & maximumWindow
          this.goawayCode = payload.readUInt32BE(4)
          this.emit('goaway', this.goawayCode, this.goawayLastStreamID, payload.length > 8 ? payload.subarray(8) : undefined)
          if (this.goawayCode) {
            this.destroy(h2Error('ERR_HTTP2_SESSION_ERROR', 'Session closed with error code ' + this.goawayCode))
          } else {
            this.#closed = true
            for (const [key, item] of this.#streams) {
              if (key % 2 === this.type && key > this.goawayLastStreamID) {
                item._peerReset = true
                item.close(7)
              }
            }
            this.close()
          }
          break
        // 未协商的扩展帧必须忽略，不能把载荷误作 HTTP/1 数据。
      }
    }

    #idle(id) {
      return id % 2 === this.type ? id >= this.#next : id > this.#last
    }
    #receiveHeaders(message, current) {
      const { flags, streamId, payload, promisedStreamId } = message
      const push = promisedStreamId !== undefined
      const end = !push && !!(flags & FLAGS.END_STREAM)
      const id = push ? promisedStreamId : streamId
      const pairs = this.#codec.decode(payload)
      const size = pairs.reduce((total, [name, value]) => total + 32 + name.length + value.length, 0)
      if (size > this._local.maxHeaderListSize) {
        if (current && !push) {
          current.close(11)
          return
        }
        this._writeFrame(FRAME.RST_STREAM, 0, id, uint32(11))
        return
      }
      if (push && (!this.type || !current || !this._local.enablePush)) throw protocolError('Unexpected push promise')
      const opening = push || !current && !this.type
      const kind = opening ? 'request' : this.type && !current?._response ? 'response' : 'trailers'
      if (opening) {
        if (id % 2 === this.type || id <= this.#last) throw protocolError('Invalid peer stream identifier')
        this.#last = id
        if (this.closed || this.#active(false) >= this._local.maxConcurrentStreams) {
          this._writeFrame(FRAME.RST_STREAM, 0, id, uint32(7))
          return
        }
      } else if (!current || current._remoteEnd) {
        if (this.#idle(id)) throw protocolError('HEADERS on idle stream')
        this._writeFrame(FRAME.RST_STREAM, 0, id, uint32(5))
        return
      }
      let fields
      try {
        fields = incomingFields(pairs, kind, api.sensitiveHeaders)
      } catch {
        if (opening) this._writeFrame(FRAME.RST_STREAM, 0, id, uint32(1))
        else current.close(1)
        return
      }
      const { headers, raw } = fields
      let stream = current
      if (opening) {
        stream = push ? new ClientHttp2Stream(this, id, headers) : new ServerHttp2Stream(this, id)
        this.#streams.set(id, stream)
        this.#timing?.open(id)
        this.#timing?.headers(id)
        stream._inboundHeaders = headers
        stream.headRequest = headers[':method'] === 'HEAD'
        streamState.get(stream).endAfterHeaders = end
        if (push) {
          stream._localEnd = true
          stream.end()
        } else stream._expect(headers)
        this.emit('stream', stream, headers, flags, raw)
      } else if (kind === 'response') {
        this.#timing?.headers(id)
        const status = headers[':status']
        if (status < 200) {
          if (end || status === 101) return stream.close(1)
          stream.emit('headers', headers, flags, raw)
          if (status === 100) stream.emit('continue')
        } else {
          stream._response = true
          if (status === 421 && this.encrypted) {
            const request = stream.sentHeaders
            this.#originSet().delete(request[':scheme'] + '://' + request[':authority'])
          }
          stream._expect(headers)
          stream.emit(id % 2 ? 'response' : 'push', headers, flags, raw)
        }
      } else {
        if (!end) return stream.close(1)
        stream.emit('trailers', headers, flags, raw)
      }
      if (end && !stream.destroyed) stream._endRemote()
    }

    #active(local) {
      let count = 0
      for (const id of this.#streams.keys()) {
        if ((id % 2 === this.type) === local) count++
      }
      return count
    }
    _enqueue(stream, fields, end) {
      if (this.closed || this.destroyed) {
        const error = this.destroyed ? invalidSession() : h2Error('ERR_HTTP2_GOAWAY_SESSION', 'Session is closing')
        process.nextTick(() => stream.destroy(error))
        return
      }
      this.#pending.push({ stream, fields, end })
      this.#activate()
    }
    #activate() {
      if (this.connecting || this.destroyed || this.closed) return
      while (this.#pending.length && this.#active(true) < this._remote.maxConcurrentStreams) {
        const { stream, fields, end } = this.#pending.shift()
        if (stream.destroyed) continue
        if (this.#next > maximumWindow) {
          stream.destroy(h2Error('ERR_HTTP2_OUT_OF_STREAMS', 'No stream ID is available'))
          continue
        }
        streamState.get(stream).id = this.#next
        this.#next += 2
        this.#streams.set(stream.id, stream)
        this.#timing?.open(stream.id)
        stream._sendWindow = this._remote.initialWindowSize
        stream._recvWindow = this._local.initialWindowSize
        stream._localEnd = end && !stream._waitForTrailers
        this._headers(stream.id, fields, stream._localEnd)
        stream._ready()
      }
    }
    _push(parent, headers, options, callback) {
      const base = parent._inboundHeaders
      const fields = outgoingFields(headers, 'request', api.sensitiveHeaders, {
        authority: base[':authority'], scheme: base[':scheme'],
      }, this._strictFields)
      if (this.#next > maximumWindow || this.#active(true) >= this._remote.maxConcurrentStreams) {
        process.nextTick(callback, h2Error('ERR_HTTP2_OUT_OF_STREAMS', 'No stream ID is available'))
        return
      }
      const stream = new ServerHttp2Stream(this, this.#next)
      this.#next += 2
      this.#streams.set(stream.id, stream)
      this.#timing?.open(stream.id)
      stream._inboundHeaders = fields.headers
      stream.headRequest = fields.headers[':method'] === 'HEAD'
      stream._endRemote()
      this._headers(parent.id, fields, false, stream.id)
      process.nextTick(callback, null, stream, fields.headers, FLAGS.END_HEADERS)
    }
    _retire(stream, error) {
      if (!stream.pending) {
        if (!this.destroyed && !stream._peerReset && (!stream._localEnd || !stream._remoteEnd)) {
          this._writeFrame(FRAME.RST_STREAM, 0, stream.id, uint32(stream.rstCode))
        }
        this.#streams.delete(stream.id)
        this.#timing?.retire(stream.id)
      } else this.#pending = this.#pending.filter(item => item.stream !== stream)
      const active = this.#outgoing.get(stream)
      this.#outgoing.delete(stream)
      if (active) process.nextTick(active.done, error)
      this.#activate()
      this.#finish()
    }
    goaway(code = 0, lastStreamID = 0, opaqueData = Buffer.alloc(0)) {
      if (this.destroyed) throw invalidSession()
      integer('code', code, 0, 0xffffffff)
      integer('lastStreamID', lastStreamID, 0, maximumWindow)
      const bytes = Buffer.concat([uint32(lastStreamID || this.#last), uint32(code), Buffer.from(opaqueData)])
      this._writeFrame(FRAME.GOAWAY, 0, 0, bytes)
      this.#sentGoaway = true
    }
    close(callback) {
      if (!this.closed && !this.destroyed && typeof callback === 'function') this.once('close', callback)
      if (this.destroyed || this.#ending) return
      this.#closed = true
      if (!this.connecting && !this.#sentGoaway) this.goaway()
      for (const { stream } of this.#pending.splice(0)) stream.close(8)
      this.#finish()
    }
    #finish() {
      if (!this.closed || this.destroyed || this.#ending || this.#streams.size) return
      this.#ending = true
      if (this.connecting) this.#socket.destroy()
      else this.#socket.end(() => this.#socket.destroy())
    }
    destroy(error, code) {
      if (this.destroyed) return
      if (typeof error === 'number') {
        code = error
        error = code ? h2Error('ERR_HTTP2_SESSION_ERROR', 'Session closed with error code ' + code) : undefined
      }
      if (!this.#socket.destroyed && !this.connecting && !this.#sentGoaway) this.goaway(code ?? (error ? 2 : 0))
      this.#shutdown(error)
    }
    #shutdown(error) {
      if (this.destroyed) return
      this.#destroyed = true
      clearTimer(this)
      this.removeAllListeners('timeout')
      for (const stream of this.#streams.values()) stream.destroy(error)
      this.#timing?.close()
      this.#timing = undefined
      for (const { stream } of this.#pending.splice(0)) stream.destroy(error)
      for (const ping of this.#pings.splice(0)) process.nextTick(ping.callback, h2Error('ERR_HTTP2_PING_CANCEL', 'HTTP2 ping cancelled'), 0)
      for (const ack of this.#acks.splice(0)) {
        if (ack.callback) process.nextTick(ack.callback, h2Error('ERR_HTTP2_SETTINGS_CANCEL', 'Settings cancelled'))
      }
      if (error && this.#sentGoaway && !this.#socket.destroyed && this.#socket.writable) {
        this.#socket.end(() => this.#socket.destroy())
      } else this.#socket.destroy()
      process.nextTick(() => {
        if (error) this.emit('error', error)
        this.emit('close')
      })
    }
  }

  Http2Session.prototype.setTimeout = setStreamTimeout

  class ClientHttp2Session extends Http2Session {
    request(headers = {}, options) {
      const { endStream, waitForTrailers, signal } = settingsObject(options)
      if (options && 'weight' in options) warnPriority('Priority signaling has been deprecated as of RFC 9113.')
      if (endStream !== undefined && typeof endStream !== 'boolean') {
        invalidArgumentType('options.endStream', 'of type boolean', endStream)
      }
      if (signal !== undefined && !(signal instanceof AbortSignal)) {
        invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
      }
      const fields = outgoingFields(headers, 'request', api.sensitiveHeaders, this._target, this._strictFields)
      const stream = new ClientHttp2Stream(this, undefined, fields.headers)
      stream._waitForTrailers = !!waitForTrailers
      stream.headRequest = fields.headers[':method'] === 'HEAD'
      if (signal) {
        const abort = () => stream.destroy(Object.assign(new Error('The operation was aborted', { cause: signal.reason }), {
          code: 'ABORT_ERR', name: 'AbortError',
        }))
        if (signal.aborted) {
          abort()
          return stream
        }
        signal.addEventListener('abort', abort, { once: true })
        stream.once('close', () => signal.removeEventListener('abort', abort))
      }
      const end = endStream ?? noPayload.has(fields.headers[':method'])
      this._enqueue(stream, fields, end)
      if (end) stream.end()
      return stream
    }
  }

  class ServerHttp2Session extends Http2Session {
    #server
    constructor(socket, options, server) {
      super(0, socket, options)
      this.#server = server
    }
    get server() { return this.#server }
    altsvc(alt, originOrStream) {
      if (this.destroyed) throw invalidSession()
      const { id, payload } = altService(alt, originOrStream)
      this._writeFrame(FRAME.ALTSVC, 0, id, payload)
    }
    origin(...origins) {
      if (this.destroyed) throw invalidSession()
      if (origins.length) this._writeFrame(FRAME.ORIGIN, 0, 0, originFields(origins))
    }
  }

  function performServerHandshake(socket, options = {}) {
    sessionOptions(options)
    api.getPackedSettings(options.settings)
    return new ServerHttp2Session(socket, options)
  }

  function connect(authority, options, listener) {
    if (typeof options === 'function') {
      listener = options
      options = undefined
    }
    options = { ...sessionOptions(options) }
    const limit = options.maxOriginSetSize
    if (limit != null) {
      if (typeof limit !== 'number') invalidArgumentType('options.maxOriginSetSize', 'of type number', limit)
      if (!(limit >= 0)) {
        throw h2Error('ERR_OUT_OF_RANGE', 'The value of "options.maxOriginSetSize" is out of range. It must be >= 0. Received ' + limit, RangeError)
      }
    }
    const url = typeof authority === 'string' ? new URL(authority) : authority
    if (!url || typeof url !== 'object') invalidArgumentType('authority', 'of type string or an instance of URL or Object', authority)
    const protocol = url.protocol || options.protocol || 'https:'
    if (protocol !== 'http:' && protocol !== 'https:') {
      throw h2Error('ERR_HTTP2_UNSUPPORTED_PROTOCOL', 'protocol "' + protocol + '" is unsupported.')
    }
    api.getPackedSettings(options.settings)
    const host = (url.hostname || url.host || 'localhost').replace(/^\[|\]$/g, '')
    const port = Number(url.port || (protocol === 'http:' ? 80 : 443))
    let socket
    if (typeof options.createConnection === 'function') socket = options.createConnection(url, options)
    else if (protocol === 'http:') socket = net.connect({ host, port, ...options })
    else {
      const servername = net.isIP(host) ? undefined : host
      socket = tls.connect({ host, port, servername, ...options, ALPNProtocols: ['h2'] })
    }
    const target = { authority: (options.servername || host) + ':' + port, scheme: protocol.slice(0, -1) }
    const session = new ClientHttp2Session(1, socket, options, target)
    if (typeof listener === 'function') session.once('connect', listener)
    return session
  }

  const promised = function (authority, options) {
    return new Promise((resolve, reject) => {
      const session = connect(authority, options, () => {
        session.off('error', reject)
        resolve(session)
      })
      session.once('error', reject)
    })
  }
  Object.defineProperty(promised, 'name', { value: 'connect' })
  Object.defineProperty(connect, Symbol.for('nodejs.util.promisify.custom'), { value: promised })

  function serverType(Base, secure) {
    return class extends Base {
      #options
      #sessions = new Set()
      constructor(options, handler) {
        const settings = { ...sessionOptions(options) }
        api.getPackedSettings(settings.settings)
        if (secure && !settings.ALPNCallback) settings.ALPNProtocols = ['h2']
        super(settings)
        this.#options = settings
        this.timeout = 0
        this.on(secure ? 'secureConnection' : 'connection', socket => {
          if (secure && socket.alpnProtocol !== 'h2') {
            if (!this.emit('unknownProtocol', socket)) socket.destroy()
            return
          }
          const session = new ServerHttp2Session(socket, settings, this)
          this.#sessions.add(session)
          session.once('close', () => this.#sessions.delete(session))
          session.on('error', error => this.emit('sessionError', error, session))
          session.on('stream', (stream, headers, flags, raw) => {
            const handled = this.emit('stream', stream, headers, flags, raw)
            if (this.listenerCount('request')) {
              const request = new (settings.Http2ServerRequest ?? api.Http2ServerRequest)(stream, headers, {}, raw)
              const response = new (settings.Http2ServerResponse ?? api.Http2ServerResponse)(stream, {})
              this.emit('request', request, response)
            } else if (!handled) stream.close(7)
          })
          if (this.timeout) session.setTimeout(this.timeout, () => {
            if (!this.emit('timeout', session)) session.destroy()
          })
          this.emit('session', session)
        })
        if (handler) this.on('request', handler)
      }
      updateSettings(settings) {
        validateSettings(settings)
        // 只更新新会话的初始设置。已建立的会话单独通过 session.settings 协商。
        this.#options.settings = { ...this.#options.settings, ...settings }
      }
      close(...args) {
        super.close(...args)
        for (const session of this.#sessions) session.close()
      }
      setTimeout(ms, handler) {
        // 服务端保存配置，建立会话时由会话的 setTimeout 校验时长。
        this.timeout = ms
        if (handler !== undefined) {
          if (typeof handler !== 'function') invalidArgumentType('callback', 'of type function', handler)
          this.on('timeout', handler)
        }
        return this
      }
    }
  }

  const Http2Server = serverType(net.Server, false)
  const Http2SecureServer = serverType(tls.Server, true)
  // 明文服务器的异步释放等待底层监听器的关闭回调，未监听时保留 ERR_SERVER_NOT_RUNNING。
  Object.defineProperty(Http2Server.prototype, Symbol.asyncDispose, {
    configurable: true, writable: true,
    value: {
      async [Symbol.asyncDispose]() {
        await new Promise((resolve, reject) => {
          net.Server.prototype.close.call(this, error => error ? reject(error) : resolve())
        })
      },
    }[Symbol.asyncDispose],
  })
  function createServer(options, handler) {
    if (typeof options === 'function') return new Http2Server({}, options)
    return new Http2Server(options, handler)
  }
  function createSecureServer(options, handler) {
    return new Http2SecureServer(options, handler)
  }
  constructorNames({
    Http2Session, ClientHttp2Session, ServerHttp2Session, Http2Server, Http2SecureServer,
    connect, createServer, createSecureServer, performServerHandshake,
  })
  return { connect, createServer, createSecureServer, performServerHandshake }
}
