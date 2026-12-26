import { invalidArgumentType } from './platform-operations'
import { commandError, parameter } from './inspector-values'

// 只转交脚本显式提交的协议事件，不拦截请求、不读取应用存储，也不根据 URL 访问文件或网络。
const network = new Set()
const storage = new Set()
const resources = new Map()
const storageSessions = new Set()
const enabled = flag => process.execArgv.includes('--experimental-' + flag)

function fields(input, required, origin = 'event') {
  const result = {}
  for (const name of required) {
    if (input?.[name] === undefined) throw new Error('Missing ' + name + ' in ' + origin)
    result[name] = input[name]
  }
  return result
}

function send(subscribers, method, params) {
  const message = JSON.stringify(params)
  for (const target of [...subscribers]) target.notify(method, JSON.parse(message))
}

function networkEvent(name, params) {
  if (!network.size || !enabled('network-inspection')) return
  const event = fields(params, ['requestId'])
  const id = event.requestId
  if (name === 'dataSent' || name === 'dataReceived') {
    const request = name === 'dataSent'
    if (!request) fields(params, ['timestamp', 'dataLength'])
    if (!ArrayBuffer.isView(params.data)) return
    for (const target of network) {
      const body = target.bodies.get(id)
      if (body) body[request ? 'sent' : 'received'].push(Buffer.from(params.data))
    }
    return
  }
  if (name !== 'webSocketCreated') Object.assign(event, fields(params, ['timestamp']))
  if (name === 'requestWillBeSent') {
    Object.assign(event, fields(params, ['wallTime', 'request']))
    event.request = fields(params.request, ['url', 'method', 'headers'], 'request')
    event.request.hasPostData = !!params.request.hasPostData
    for (const target of network) target.bodies.set(id, { sent: [], received: [], encoding: params.charset })
  } else if (name === 'responseReceived') {
    Object.assign(event, fields(params, ['type', 'response']))
    event.response = fields(params.response, ['url', 'status', 'statusText', 'headers'], 'response')
    event.response.charset = params.response.charset ?? ''
    event.response.mimeType = params.response.mimeType ?? ''
    for (const target of network) {
      const body = target.bodies.get(id)
      if (body) body.charset = event.response.charset
    }
  } else if (name === 'loadingFailed') {
    Object.assign(event, fields(params, ['type', 'errorText']))
    for (const target of network) target.bodies.delete(id)
  } else if (name === 'loadingFinished') {
    for (const target of network) {
      const body = target.bodies.get(id)
      if (body) body.finished = true
    }
  } else if (name === 'webSocketCreated') {
    Object.assign(event, fields(params, ['url']))
  } else if (name === 'webSocketHandshakeResponseReceived') {
    event.response = fields(params.response, ['status', 'statusText', 'headers'], 'response')
  }
  if (name === 'requestWillBeSent' || name === 'webSocketCreated') event.initiator = { type: 'script' }
  send(network, 'Network.' + name, event)
}

function storageEvent(name, params) {
  if (!storageSessions.size || !enabled('storage-inspection')) return
  if (name === 'registerStorage') {
    const { isLocalStorage, storageMap } = fields(params, ['isLocalStorage', 'storageMap'])
    // 注册更新连接自己的快照，即使尚未订阅通知。增删事件本身不改变快照中的内容。
    for (const target of storageSessions) {
      const store = target.stores.get(isLocalStorage)
      for (const [key, value] of Object.entries(storageMap)) store.set(key, value)
    }
    return
  }
  const { storageId } = fields(params, ['storageId'])
  const event = { storageId: fields(storageId, ['isLocalStorage', 'securityOrigin', 'storageKey'], 'storageId') }
  if (name !== 'domStorageItemsCleared') Object.assign(event, fields(params, ['key']))
  if (name === 'domStorageItemUpdated') Object.assign(event, fields(params, ['oldValue']))
  if (name === 'domStorageItemAdded' || name === 'domStorageItemUpdated') Object.assign(event, fields(params, ['newValue']))
  // Node 的存储域开关控制查询。开启实验功能后，显式通知仍会送达所有已连接的会话。
  send(storageSessions, 'DOMStorage.' + name, event)
}

function events(names, dispatch) {
  const api = {}
  for (const name of names) {
    api[name] = {
      [name](params) {
        if (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params))) {
          invalidArgumentType('params', 'of type object', params)
        }
        dispatch(name, params ?? {})
      },
    }[name]
  }
  return api
}

export const Network = events([
  'requestWillBeSent', 'responseReceived', 'loadingFinished', 'loadingFailed', 'dataSent', 'dataReceived',
  'webSocketCreated', 'webSocketClosed', 'webSocketHandshakeResponseReceived',
], networkEvent)
export const DOMStorage = events([
  'domStorageItemAdded', 'domStorageItemRemoved', 'domStorageItemUpdated', 'domStorageItemsCleared', 'registerStorage',
], storageEvent)
export const NetworkResources = {
  put(url, data) {
    if (!enabled('inspector-network-resource')) {
      process.emitWarning('The --experimental-inspector-network-resource option is not enabled. ' +
        'Please enable it to use the putNetworkResource function')
      return
    }
    if (typeof url !== 'string') invalidArgumentType('url', 'of type string', url)
    if (typeof data !== 'string') invalidArgumentType('data', 'of type string', data)
    resources.set(url, Buffer.from(data, 'utf8'))
  },
}

function resourceInteger(value, fallback) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647) {
    throw commandError('Invalid parameters', -32602)
  }
  return value
}

// 协议按 UTF-8 字节定位。切片边缘不完整的码点不进入返回字符串，游标仍按请求字节数移动。
function resourceText(bytes, start, size) {
  let end = size < 0 ? bytes.length : Math.min(start + size, bytes.length)
  while (start < end && (bytes[start] & 0xc0) === 0x80) start++
  while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
  return bytes.toString('utf8', start, end)
}

export class LocalEvents {
  bodies = new Map()
  #offsets = new Map()

  constructor(notify) {
    this.notify = notify
    if (enabled('storage-inspection')) this.attachStorage()
  }

  attachStorage() {
    this.stores ??= new Map([[true, new Map()], [false, new Map()]])
    storageSessions.add(this)
  }

  disconnect() {
    network.delete(this)
    storage.delete(this)
    this.bodies.clear()
    this.#offsets.clear()
    storageSessions.delete(this)
    this.stores?.clear()
  }

  command(method, params) {
    if (method === 'Network.enable') {
      network.add(this)
      return {}
    }
    if (method === 'Network.disable') {
      network.delete(this)
      return {}
    }
    if (method === 'Network.getRequestPostData' || method === 'Network.getResponseBody') {
      const id = parameter(params.requestId)
      const body = this.bodies.get(id)
      if (!body) throw commandError('Request not found', -32602)
      const request = method === 'Network.getRequestPostData'
      if (request) {
        if (!body.encoding) throw commandError('Unable to serialize binary request body')
        return { postData: new TextDecoder(body.encoding).decode(Buffer.concat(body.sent)) }
      }
      if (!body.finished) throw commandError('Response data is not finished yet', -32602)
      const bytes = Buffer.concat(body.received)
      this.bodies.delete(id)
      if (body.charset) return { body: new TextDecoder(body.charset).decode(bytes), base64Encoded: false }
      return { body: bytes.toString('base64'), base64Encoded: true }
    }
    if (method === 'Network.loadNetworkResource') {
      const url = parameter(params.url)
      if (!enabled('inspector-network-resource')) {
        throw commandError('Network resource loading is not enabled. This feature is experimental and requires ' +
          '--experimental-inspector-network-resource flag to be set.')
      }
      if (!resources.get(url)?.length) return { resource: { success: false } }
      return { resource: { success: true, stream: url } }
    }
    if (enabled('inspector-network-resource') && (method === 'IO.read' || method === 'IO.close')) {
      const handle = parameter(params.handle)
      if (method === 'IO.close') {
        resources.delete(handle)
        return {}
      }
      // 句柄只在脚本注册表内查找，不把名称解析为路径或网络地址。
      const start = resourceInteger(params.offset, this.#offsets.get(handle) ?? 0)
      // Node 的单次默认读取长度不限制资源总长，也不限制显式请求的长度。
      const size = resourceInteger(params.size, 1 << 20)
      const bytes = resources.get(handle)
      if (!bytes || start < 0 || start >= bytes.length) return { data: '', eof: true }
      if (params.offset === undefined) this.#offsets.set(handle, start + size)
      return { data: resourceText(bytes, start, size), eof: false }
    }
    if (enabled('storage-inspection')) {
      if (method === 'DOMStorage.enable') {
        this.attachStorage()
        storage.add(this)
        return {}
      }
      if (method === 'DOMStorage.disable') {
        storage.delete(this)
        return {}
      }
      if (method === 'DOMStorage.getDOMStorageItems') {
        const store = this.stores?.get(parameter(params.storageId?.isLocalStorage, 'boolean'))
        if (!storage.has(this)) throw commandError('DOMStorage domain is not enabled')
        return { entries: [...store] }
      }
    }
    throw commandError("'" + method + "' wasn't found", -32601)
  }
}
