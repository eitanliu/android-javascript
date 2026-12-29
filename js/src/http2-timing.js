import { beginTiming } from './diagnostics'
import { FRAME, PREFACE } from './http2-frames'

// 会话字节按实际传输的协议数据计数，流字节只累计 DATA 正文。未观察到的事件不填时间。
export function sessionTiming(type) {
  const complete = beginTiming('http2', 'Http2Session')
  if (!complete) return
  const stats = {
    bytesWritten: 0, bytesRead: 0, framesReceived: 0, framesSent: 0,
    maxConcurrentStreams: 0, streamCount: 0, type,
  }
  const streams = new Map()
  let duration = 0

  function retire(id) {
    const active = streams.get(id)
    if (!active) return
    streams.delete(id)
    duration += active.end.elapsed()
    active.end(active.detail)
  }

  return {
    open(id) {
      const end = beginTiming('http2', 'Http2Stream')
      if (!end) return
      streams.set(id, { end, detail: { bytesRead: 0, bytesWritten: 0, id } })
      stats.streamCount++
      stats.maxConcurrentStreams = Math.max(stats.maxConcurrentStreams, streams.size)
    },
    sent(packet) {
      stats.bytesWritten += packet.length
      if (packet === PREFACE) return
      // 一个 HEADERS 写入可以包含多个 CONTINUATION 帧。
      for (let cursor = 0; cursor < packet.length;) {
        const size = packet.readUIntBE(cursor, 3)
        stats.framesSent++
        if (size && packet[cursor + 3] === FRAME.DATA) {
          const stream = streams.get(packet.readUInt32BE(cursor + 5))
          if (stream) {
            stream.detail.bytesWritten += size
            stream.detail.timeToFirstByteSent ??= stream.end.elapsed()
          }
        }
        cursor += size + 9
      }
    },
    received(length) {
      stats.bytesRead += length
    },
    frameReceived() {
      stats.framesReceived++
    },
    headers(id) {
      const stream = streams.get(id)
      if (stream) stream.detail.timeToFirstHeader ??= stream.end.elapsed()
    },
    data(id, length) {
      const stream = streams.get(id)
      if (!stream || !length) return
      stream.detail.bytesRead += length
      stream.detail.timeToFirstByte ??= stream.end.elapsed()
    },
    ping(duration) {
      stats.pingRTT = duration
    },
    retire,
    close() {
      for (const id of streams.keys()) retire(id)
      if (stats.streamCount) stats.streamAverageDuration = duration / stats.streamCount
      complete(stats)
    },
  }
}
