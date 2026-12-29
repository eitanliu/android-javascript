import { invalidArgumentType } from './platform-operations'
import { h2Error } from './http2-fields'

// RFC 7838 和 RFC 8336 的源字段都以两个字节标记长度。URL 输入先按标准序列化。
const maxLength = 0x4000 - 2

function field(value) {
  const bytes = Buffer.allocUnsafe(2 + value.length)
  bytes.writeUInt16BE(value.length)
  bytes.write(value, 2, value.length, 'latin1')
  return bytes
}

function invalidOrigin(type) {
  const code = type === 'ALTSVC' ? 'ERR_HTTP2_ALTSVC_INVALID_ORIGIN' : 'ERR_HTTP2_INVALID_ORIGIN'
  throw h2Error(code, 'HTTP/2 ' + type + ' frames require a valid origin', TypeError)
}

function checkLength(type, length) {
  if (length > maxLength) {
    throw h2Error('ERR_HTTP2_' + type + '_LENGTH', 'HTTP/2 ' + type + ' frames are limited to 16382 bytes', TypeError)
  }
}

export function altService(alt, target) {
  let origin
  let id = 0
  if (typeof target === 'number') {
    if (!Number.isInteger(target) || target <= 0 || target > 0xffffffff) {
      const message = 'The value of "originOrStream" is out of range. It must be > 0 && < 4294967296. Received ' + target
      throw h2Error('ERR_OUT_OF_RANGE', message, RangeError)
    }
    id = target
    origin = ''
  } else if (target !== undefined) {
    if (typeof target === 'string') origin = new URL(target).origin
    else if (target && typeof target === 'object') origin = target.origin
    if (typeof origin !== 'string') {
      invalidArgumentType('originOrStream', 'one of type string or number or an instance of URL or Object', target)
    }
    if (!origin || origin === 'null') invalidOrigin('ALTSVC')
  }
  if (typeof alt !== 'string') invalidArgumentType('alt', 'of type string', alt)
  if (/[^\x09\x20-\x5b\x5d-\x7e\x80-\xff]/.test(alt)) throw h2Error('ERR_INVALID_CHAR', 'Invalid character in alt', TypeError)
  checkLength('ALTSVC', alt.length + (origin?.length ?? 0))
  if (origin === undefined) invalidOrigin('ALTSVC')
  return { id, payload: Buffer.concat([field(origin), Buffer.from(alt, 'latin1')]) }
}

export function originFields(origins) {
  let length = 0
  const values = origins.map(input => {
    let value = input
    if (typeof value === 'string') value = new URL(value).origin
    else if (value && typeof value === 'object') value = value.origin
    if (typeof value !== 'string') invalidArgumentType('origin', 'of type string', value)
    if (value === 'null') invalidOrigin('ORIGIN')
    length += value.length
    return value
  })
  checkLength('ORIGIN', length)
  return Buffer.concat(values.map(field))
}

// 先核对整帧的字段边界。收到不完整的扩展字段时不能交付部分来源。
export function parseOrigins(payload) {
  const values = []
  for (let offset = 0; offset < payload.length;) {
    if (offset + 2 > payload.length) return
    const length = payload.readUInt16BE(offset)
    offset += 2
    if (offset + length > payload.length) return
    values.push(payload.toString('latin1', offset, offset + length))
    offset += length
  }
  return values
}
