import { invalidArgumentType } from './platform-operations'
import { Http2ServerRequest, Http2ServerResponse } from './http2-compat'

// 仅处理 SETTINGS 载荷，无需套接字。协议常量和默认值与构建时的 Node.js 对齐。
const constants = {}
for (const [key, value, enumerable] of NODE_HTTP2_CONSTANTS) {
  Object.defineProperty(constants, key, { value, enumerable })
}
const fields = new Map([
  [1, 'headerTableSize'], [2, 'enablePush'], [3, 'maxConcurrentStreams'], [4, 'initialWindowSize'],
  [5, 'maxFrameSize'], [6, 'maxHeaderListSize'], [8, 'enableConnectProtocol'],
])
const boolean = new Set([2, 8])
const maximum = 0xffffffff

function invalid(name, actual, min, max) {
  const message = 'Invalid value for setting "' + name + '": ' + actual
  const code = 'ERR_HTTP2_INVALID_SETTING_VALUE'
  if (min === undefined) throw Object.assign(new TypeError(message), { code, actual })
  throw Object.assign(new RangeError(message), { code, actual, min, max })
}

function range(name, value, min = 0, max = maximum) {
  if (value !== undefined && (typeof value !== 'number' || value < min || value > max)) {
    invalid(name, value, min, max)
  }
}

function validate(settings) {
  const custom = settings.customSettings
  if (custom !== undefined) {
    if (!custom || typeof custom !== 'object' || Array.isArray(custom)) {
      invalidArgumentType('customSettings', 'an instance of Number', custom)
    }
    const entries = Object.entries(custom)
    // Node 在 SETTINGS 中最多接受十个扩展标识符。
    if (entries.length > 10) {
      throw Object.assign(new Error('Number of custom settings exceeds MAX_ADDITIONAL_SETTINGS'), {
        code: 'ERR_HTTP2_TOO_MANY_CUSTOM_SETTINGS',
      })
    }
    for (const [key, value] of entries) {
      range('customSettings:id', Number(key), 0, 65535)
      range('customSettings:value', Number(value))
    }
  }
  range('headerTableSize', settings.headerTableSize)
  range('initialWindowSize', settings.initialWindowSize, 0, 0x7fffffff)
  range('maxFrameSize', settings.maxFrameSize, 16384, 0xffffff)
  range('maxConcurrentStreams', settings.maxConcurrentStreams)
  range('maxHeaderListSize', settings.maxHeaderListSize)
  range('maxHeaderSize', settings.maxHeaderSize)
  for (const key of ['enablePush', 'enableConnectProtocol']) {
    if (settings[key] !== undefined && typeof settings[key] !== 'boolean') invalid(key, settings[key])
  }
}

function getDefaultSettings() {
  return Object.assign(Object.create(null), NODE_HTTP2_DEFAULTS)
}

export function validateSettings(settings) {
  if (settings === undefined) return
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    invalidArgumentType('settings', 'of type object', settings)
  }
  validate(settings)
}

function getPackedSettings(settings) {
  if (settings === undefined) return Buffer.alloc(0)
  validateSettings(settings)
  const values = { ...settings }
  const extra = new Map()
  // 与参考版本的扩展设置槽位对应。同一项同时有显式名称时，显式名称优先。
  const slots = [0, 2, 4, 5, 3, 6, 8]
  for (const key in values.customSettings) {
    const value = values.customSettings[key]
    if (typeof value !== 'number') continue
    const id = Number(key)
    if (!(id > 0 && id <= 65535)) invalid('Range Error', id, 0, 65535)
    if (!(value > 0 && value <= maximum)) invalid('Range Error', value, 0, maximum)
    if (slots[id]) values[fields.get(slots[id])] ??= value
    else extra.set(id, value)
  }
  if (values.maxHeaderSize !== undefined && values.maxHeaderSize !== values.maxHeaderListSize) {
    process.emitWarning('settings.maxHeaderSize overwrite settings.maxHeaderListSize')
    values.maxHeaderListSize = values.maxHeaderSize
  }
  const records = []
  for (const [id, key] of fields) {
    if (values[key] !== undefined) records.push([id, Number(values[key])])
  }
  records.push(...extra)
  const bytes = Buffer.allocUnsafe(records.length * 6)
  let offset = 0
  for (const [id, value] of records) {
    if ((boolean.has(id) || id === 9) && value > 1 || id === 5 && (value < 16384 || value > 0xffffff) ||
        id === 4 && value > 0x7fffffff) return
    offset = bytes.writeUInt16BE(id, offset)
    offset = bytes.writeUInt32BE(value >>> 0, offset)
  }
  return bytes
}

function getUnpackedSettings(buf, options = undefined) {
  if (!ArrayBuffer.isView(buf) || buf.length === undefined) {
    invalidArgumentType('buf', 'an instance of Buffer or TypedArray', buf)
  }
  if (buf.length % 6) {
    throw Object.assign(new RangeError('Packed settings length must be a multiple of six'), {
      code: 'ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH',
    })
  }
  const settings = {}
  for (let i = 0; i < buf.length; i += 6) {
    const id = buf[i] * 256 + buf[i + 1]
    const value = buf[i + 2] * 0x1000000 + (buf[i + 3] << 16) + (buf[i + 4] << 8) + buf[i + 5]
    const key = fields.get(id)
    if (id === 6) settings.maxHeaderSize = value
    if (key) settings[key] = boolean.has(id) ? value !== 0 : value
    else (settings.customSettings ??= {})[id] = value
  }
  if (options?.validate) validate(settings)
  return settings
}

export const http2 = {
  constants, getDefaultSettings, getPackedSettings, getUnpackedSettings, sensitiveHeaders: Symbol('sensitiveHeaders'),
  Http2ServerRequest, Http2ServerResponse,
}
