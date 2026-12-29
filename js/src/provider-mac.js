import { inspect } from 'node-inspect-extracted'
import { failure, invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'

function checkedName(field, value) {
  if (typeof value !== 'string') invalidArgumentType(field, 'of type string', value)
  if (!value || value.includes('\0')) {
    const kind = field.includes('.') ? 'property' : 'argument'
    throw failure(TypeError, 'ERR_INVALID_ARG_VALUE',
      "The " + kind + " '" + field + "' must be non-empty and contain no NUL bytes. Received " + inspect(value))
  }
  return value
}

function binary(value) {
  return ArrayBuffer.isView(value) || value instanceof ArrayBuffer ||
    typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer
}

// 逐个读取选项。在验证密钥类型后才检查当前提供程序是否支持这些选项。
function macOptions(options) {
  if (options === undefined) return {}
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalidArgumentType('options', 'of type object', options)
  const { digest } = options
  if (digest !== undefined) checkedName('options.digest', digest)
  let extra
  for (const name of ['cipher', 'iv', 'customization', 'salt', 'outputLength']) {
    const value = options[name]
    if (value === undefined) continue
    extra ??= name
    const field = 'options.' + name
    if (name === 'cipher') checkedName(field, value)
    else if (name === 'outputLength') {
      if (typeof value !== 'number') invalidArgumentType(field, 'of type number', value)
      if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
        const range = Number.isInteger(value) ? '>= 0 && <= 4294967295' : 'an integer'
        throw failure(RangeError, 'ERR_OUT_OF_RANGE',
          'The value of "' + field + '" is out of range. It must be ' + range + '. Received ' + value)
      }
    } else if (!binary(value)) invalidArgumentType(field, 'an instance of ArrayBuffer, Buffer, TypedArray, or DataView', value)
  }
  return { digest, extra }
}

function checkedEncoding(name, value) {
  if (value === undefined) return
  if (typeof value !== 'string') invalidArgumentType(name, 'of type string', value)
  const normalized = value.toLowerCase() || 'utf8'
  if (name === 'outputEncoding' && normalized === 'buffer') return
  if (!Buffer.isEncoding(normalized)) {
    throw failure(TypeError, 'ERR_INVALID_ARG_VALUE', "The argument '" + name + "' is invalid. Received " + inspect(value))
  }
  return normalized
}

// Mac 和 Hmac 是两种不同的流。只在内部保留原有 HMAC 实例，不能把 digest 方法暴露给调用者。
export function macType(LazyTransform, Hmac, KeyObject) {
  const handles = new WeakMap()
  function Mac(algorithm, key, options) {
    if (!new.target) return new Mac(algorithm, key, options)
    checkedName('algorithm', algorithm)
    const { digest, extra } = macOptions(options)
    if (!binary(key) && !(key instanceof KeyObject && key.type === 'secret')) {
      invalidArgumentType('key', 'an instance of ArrayBuffer, Buffer, TypedArray, DataView, or KeyObject', key)
    }
    if (algorithm.toLowerCase() !== 'hmac') throw failure(TypeError, 'ERR_CRYPTO_INVALID_MAC', 'Invalid MAC: ' + algorithm)
    if (!digest) throw failure(TypeError, 'ERR_INVALID_ARG_VALUE', "The property 'options.digest' is required for HMAC")
    if (extra) {
      throw failure(TypeError, 'ERR_INVALID_ARG_VALUE', "The property 'options." + extra + "' is not supported by MAC " + algorithm)
    }
    try {
      handles.set(this, new Hmac(digest, key))
    } catch (error) {
      if (error.message.startsWith('Unsupported digest:')) {
        throw failure(Error, 'ERR_OSSL_EVP_UNSUPPORTED', 'error:0308010C:digital envelope routines::unsupported')
      }
      if (error.message === 'Variable output is not supported for this operation') {
        throw failure(Error, 'ERR_CRYPTO_OPERATION_FAILED', 'Failed to initialize MAC')
      }
      throw error
    }
    LazyTransform.call(this, options)
  }
  function active(receiver) {
    const handle = handles.get(receiver)
    if (handle === null) throw failure(Error, 'ERR_CRYPTO_MAC_FINALIZED', 'MAC already finalized')
    if (!handle) throw failure(TypeError, 'ERR_INVALID_THIS', 'Value of "this" must be of type Mac')
    return handle
  }
  function update(data, encoding) {
    const handle = active(this)
    if (typeof data === 'string') {
      encoding = checkedEncoding('inputEncoding', encoding)
      if (encoding === 'hex' && data.length % 2) {
        throw failure(TypeError, 'ERR_INVALID_ARG_VALUE',
          "The argument 'encoding' is invalid for data of length " + data.length + ". Received 'hex'")
      }
    } else if (!ArrayBuffer.isView(data)) {
      invalidArgumentType('data', 'of type string or an instance of Buffer, TypedArray, or DataView', data)
    }
    try {
      handle.update(data, encoding)
    } catch (error) {
      handles.set(this, null)
      throw error
    }
    return this
  }
  function final(encoding) {
    const handle = active(this)
    const output = checkedEncoding('outputEncoding', encoding)
    handles.set(this, null)
    return handle.digest(output)
  }
  Object.setPrototypeOf(Mac, LazyTransform)
  Object.setPrototypeOf(Mac.prototype, LazyTransform.prototype)
  Object.assign(Mac.prototype, {
    _transform(input, encoding, done) {
      try {
        update.call(this, input, encoding)
      } catch (error) {
        done(error)
        return
      }
      done()
    },
    _flush(done) {
      try {
        this.push(final.call(this))
      } catch (error) {
        done(error)
        return
      }
      done()
    },
    update, final,
  })
  constructorNames({ Mac, update, final })
  return Mac
}
