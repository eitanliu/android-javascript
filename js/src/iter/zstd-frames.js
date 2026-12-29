import { Decompress } from 'fzstd'
import { decompressWithDictionary } from './zstd-dictionary'

// 字典接口只接受完整的一帧。复制尚未完成的输入，源迭代器复用缓冲区时也保留实际接收的字节。
function dictionaryFrame(dictionary, emit) {
  let data = Buffer.alloc(0)
  let size = 0
  return {
    push(chunk, end) {
      if (size + chunk.length > data.length) {
        const expanded = Buffer.allocUnsafeSlow(Math.max(size + chunk.length, data.length * 2))
        expanded.set(data.subarray(0, size))
        data = expanded
      }
      data.set(chunk, size)
      size += chunk.length
      if (end) emit(decompressWithDictionary(data.subarray(0, size), dictionary))
    },
  }
}

function truncated() {
  return Object.assign(new Error('unexpected end of file'), { errno: -5, code: 'Z_BUF_ERROR' })
}

function unknown() {
  return Object.assign(new Error('Unknown frame descriptor'), { errno: 10, code: 'ZSTD_error_prefix_unknown' })
}

// RFC 8878 第 3 节。逐段定位实际的帧末尾，避免在压缩数据内搜索魔数。
// 每个完整帧都交给解码器，只有帧间的未知前缀能结束拼接输入，第一帧无效和截断仍要报错。
export function zstdDecoder(dictionary, strict = false) {
  const header = Buffer.alloc(4)
  let count = 0
  let frame
  let complete = false
  let trailing = false
  let consumed = 0
  let state = 'magic'
  let remaining = 4
  let checksum = 0
  let last = false
  const next = (name, length) => {
    state = name
    remaining = length
    count = 0
  }
  function ignoreTail() {
    if (strict) {
      throw Object.assign(new TypeError('Trailing junk found after the end of the compressed stream'), {
        code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END',
      })
    }
    consumed -= count
    trailing = true
  }
  function prefix() {
    const bits = header.readUInt32LE()
    if ((bits & 0xfffffff0) === 0x184d2a50) next('skip-size', 4)
    else if (bits === 0xfd2fb528) next('descriptor', 1)
    else if (!complete) throw unknown()
    else ignoreTail()
  }
  function partialPrefix() {
    const regular = header[0] === 0x28 && (count < 2 || header[1] === 0xb5) && (count < 3 || header[2] === 0x2f)
    const skip = (header[0] & 0xf0) === 0x50 && (count < 2 || header[1] === 0x2a) && (count < 3 || header[2] === 0x4d)
    if (regular || skip) return
    if (!complete) throw unknown()
    ignoreTail()
  }
  function advance() {
    switch (state) {
      case 'descriptor': {
        const flags = header[0]
        const single = !!(flags & 32)
        checksum = flags & 4
        const length = Number(!single) + [0, 1, 2, 4][flags & 3] + [Number(single), 2, 4, 8][flags >> 6]
        next('fields', length)
        break
      }
      case 'fields':
        next('block-header', 3)
        break
      case 'block-header': {
        const block = header.readUIntLE(0, 3)
        last = !!(block & 1)
        const length = (block & 6) === 2 ? 1 : block >>> 3
        next('block', length + (last ? checksum : 0))
        break
      }
      case 'block':
        if (last) next('magic', 4)
        else next('block-header', 3)
        break
      case 'skip-size':
        next('skip', header.readUInt32LE())
        break
      case 'skip':
        next('magic', 4)
    }
  }
  function decode(chunk, final) {
    try {
      frame.push(chunk, final)
    } catch (error) {
      if (error.code === 5) throw truncated()
      if (typeof error.code === 'number') {
        throw Object.assign(new Error('Data corruption detected', { cause: error }), {
          code: 'ZSTD_error_corruption_detected', errno: 20,
        })
      }
      throw error
    }
  }
  return {
    get consumed() { return consumed },
    write(chunk, end, emit) {
      if (trailing) return
      if (end) {
        if (state === 'magic' && count && complete && strict) ignoreTail()
        if (state !== 'magic' || !complete) throw truncated()
        return
      }
      let start = 0
      let cursor = 0
      while (cursor < chunk.length) {
        const size = Math.min(remaining, chunk.length - cursor)
        if (!['block', 'fields', 'skip'].includes(state)) {
          header.set(chunk.subarray(cursor, cursor + size), count)
          count += size
        }
        cursor += size
        consumed += size
        remaining -= size
        if (state === 'magic') {
          start = cursor
          if (remaining) {
            partialPrefix()
            break
          }
          prefix()
          if (trailing) return
          if (state === 'descriptor') {
            frame = dictionary?.length ? dictionaryFrame(dictionary, emit) :
              new Decompress(data => { if (data.length) emit(Buffer.from(data)) })
            decode(Buffer.from(header), false)
          }
          continue
        }
        while (!remaining) advance()
        if (state === 'magic') {
          if (frame) decode(chunk.subarray(start, cursor), true)
          frame = undefined
          complete = true
          start = cursor
        }
      }
      if (frame && cursor > start) decode(chunk.subarray(start, cursor), false)
    },
    close() { frame = undefined },
  }
}
