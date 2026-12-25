import { invalidArgumentType } from './platform-operations'

export function bounds(name) {
  const message = name ? '"' + name + '" is outside of buffer bounds' : 'Attempt to access memory outside buffer bounds'
  throw Object.assign(new RangeError(message), { code: 'ERR_BUFFER_OUT_OF_BOUNDS' })
}

export function outOfRange(name, constraint, value) {
  const received = Number.isInteger(value) && Math.abs(value) > 0x100000000
    ? String(value).replace(/\B(?=(\d{3})+(?!\d))/g, '_') : value
  const message = 'The value of "' + name + '" is out of range. It must be ' + constraint + '. Received ' + received
  throw Object.assign(new RangeError(message), { code: 'ERR_OUT_OF_RANGE' })
}

export function checkInteger(value, name, min, max, conjunction = '&&') {
  if (typeof value !== 'number') invalidArgumentType(name, 'of type number', value)
  if (!Number.isInteger(value) && Math.abs(value) !== Infinity) outOfRange(name, 'an integer', value)
  if (min > max) bounds()
  if (value < min || value > max) outOfRange(name, '>= ' + min + ' ' + conjunction + ' <= ' + max, value)
}

function checkOffset(array, offset, width) {
  checkInteger(offset, 'offset', 0, array.length - width, 'and')
}

function checkValue(value, width, signed) {
  const bits = width * 8 - Number(signed)
  const limit = 2 ** bits
  const min = signed ? -limit : 0
  if (value < min || value > limit - 1) {
    const constraint = width <= 4 ? '>= ' + min + ' and <= ' + (limit - 1)
      : '>= ' + (signed ? '-(2 ** ' + bits + ')' : '0') + ' and < 2 ** ' + bits
    outOfRange('value', constraint, value)
  }
}

// 宽度由调用者指定时不带默认偏移。先验证完整范围，再按字节顺序写入，避免部分写入。
function writeInteger(array, value, offset, width, signed, little) {
  checkValue(value, width, signed)
  checkOffset(array, offset, width)
  // 低 32 位走整数转换，40/48 位的高位按原数值向下取整。负小数跨字边界时有可见区别。
  let remaining = value >>> 0
  for (let i = 0; i < width; i++) {
    if (i === 4) remaining = Math.floor(value / 0x100000000)
    array[offset + (little ? i : width - 1 - i)] = remaining & 255
    remaining >>>= 8
  }
  return offset + width
}

function readInteger(array, offset, width, signed, little) {
  checkOffset(array, offset, width)
  let result = 0
  for (let i = 0; i < width; i++) result = result * 256 + array[offset + (little ? width - 1 - i : i)]
  if (signed && result >= 2 ** (width * 8 - 1)) result -= 2 ** (width * 8)
  return result
}

export function installNumbers(prototype) {
  for (const signed of [true, false]) {
    for (const width of [0, 1, 2, 4]) {
      for (const order of width === 1 ? [''] : ['BE', 'LE']) {
        const suffix = (signed ? 'Int' : 'UInt') + (width ? width * 8 : '') + order
        const little = order === 'LE'
        const read = width ? function (offset) {
          return readInteger(this, offset === undefined ? 0 : offset, width, signed, little)
        } : function (offset, byteLength) {
          if (offset === undefined) invalidArgumentType('offset', 'of type number', offset)
          checkInteger(byteLength, 'byteLength', 1, 6, 'and')
          return readInteger(this, offset, byteLength, signed, little)
        }
        const write = width ? function (value, offset = 0) {
          return writeInteger(this, +value, offset, width, signed, little)
        } : function (value, offset, byteLength) {
          checkInteger(byteLength, 'byteLength', 1, 6, 'and')
          return writeInteger(this, +value, offset, byteLength, signed, little)
        }
        prototype['read' + suffix] = read
        prototype['write' + suffix] = write
        if (!signed) {
          prototype['read' + suffix.replace('UInt', 'Uint')] = read
          prototype['write' + suffix.replace('UInt', 'Uint')] = write
        }
      }
    }
  }
  // 浮点转换交给引擎，以保留负零、舍入和 NaN 的平台表示。
  for (const width of [4, 8]) {
    for (const order of ['BE', 'LE']) {
      const little = order === 'LE'
      const suffix = (width === 4 ? 'Float' : 'Double') + order
      const get = DataView.prototype['getFloat' + width * 8]
      const set = DataView.prototype['setFloat' + width * 8]
      prototype['read' + suffix] = function (offset = 0) {
        checkOffset(this, offset, width)
        return get.call(new DataView(this.buffer, this.byteOffset, this.byteLength), offset, little)
      }
      prototype['write' + suffix] = function (value, offset = 0) {
        value = +value
        checkOffset(this, offset, width)
        set.call(new DataView(this.buffer, this.byteOffset, this.byteLength), offset, value, little)
        return offset + width
      }
    }
  }
}
