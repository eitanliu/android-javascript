import { invalidArgumentType } from './platform-operations'
import { commandError, parameter } from './inspector-values'

// 只转交脚本显式提交的协议事件，不拦截请求、不读取应用存储，也不根据 URL 访问文件或网络。
const network = new Set()
const storage = new Set()
const resources = new Map()
const stores = new Map()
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
  } else if (name === 'webSocketCreated') {
    Object.assign(event, fields(params, ['url']))
  } else if (name === 'webSocketHandshakeResponseReceived') {
    event.response = fields(params.response, ['status', 'statusText', 'headers'], 'response')
  }
  if (name === 'requestWillBeSent' || name === 'webSocketCreated') event.initiator = { type: 'script' }
  send(network, 'Network.' + name, event)
}

function storageEvent(name, params) {
  if (!storage.size || !enabled('storage-inspection')) return
  if (name === 'registerStorage') {
    const { isLocalStorage, storageMap } = fields(params, ['isLocalStorage', 'storageMap'])
    stores.set(isLocalStorage, new Map(Object.entries(storageMap)))
    return
  }
  const { storageId } = fields(params, ['storageId'])
  const event = { storageId: fields(storageId, ['isLocalStorage', 'securityOrigin', 'storageKey'], 'storageId') }
  if (name !== 'domStorageItemsCleared') Object.assign(event, fields(params, ['key']))
  if (name === 'domStorageItemUpdated') Object.assign(event, fields(params, ['oldValue']))
  if (name === 'domStorageItemAdded' || name === 'domStorageItemUpdated') Object.assign(event, fields(params, ['newValue']))
  const store = stores.get(event.storageId.isLocalStorage)
  if (name === 'domStorageItemsCleared') store?.clear()
  else if (name === 'domStorageItemRemoved') store?.delete(event.key)
  else store?.set(event.key, event.newValue)
  send(storage, 'DOMStorage.' + name, event)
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
    resources.set(url, data)
  },
}

export class LocalEvents {
  bodies = new Map()
  #offsets = new Map()

  constructor(notify) {
    this.notify = notify
  }

  disconnect() {
    network.delete(this)
    storage.delete(this)
    this.bodies.clear()
    this.#offsets.clear()
    if (!storage.size) stores.clear()
  }

  command(method, params) {
    if (method === 'Network.enable') {
      network.add(this)
      return {}
    }
    if (method === 'Network.disable') {
      network.delete(this)
      this.bodies.clear()
      return {}
    }
    if (method === 'Network.getRequestPostData' || method === 'Network.getResponseBody') {
      const body = this.bodies.get(parameter(params.requestId))
      const request = method === 'Network.getRequestPostData'
      const chunks = request ? body?.sent : body?.received
      if (!chunks?.length) throw commandError('Request not found', -32602)
      const bytes = Buffer.concat(chunks)
      if (request) return { postData: new TextDecoder(body.encoding || 'utf-8').decode(bytes) }
      if (body.charset) return { body: new TextDecoder(body.charset).decode(bytes), base64Encoded: false }
      return { body: bytes.toString('base64'), base64Encoded: true }
    }
    if (method === 'Network.loadNetworkResource') {
      const url = parameter(params.url)
      if (!enabled('inspector-network-resource')) {
        throw commandError('Network resource loading is not enabled. This feature is experimental and requires --experimental-inspector-network-resource')
      }
      if (!resources.has(url)) return { resource: { success: false } }
      this.#offsets.set(url, 0)
      return { resource: { success: true, stream: url } }
    }
    if (enabled('inspector-network-resource') && (method === 'IO.read' || method === 'IO.close')) {
      const handle = parameter(params.handle)
      if (method === 'IO.close') {
        this.#offsets.delete(handle)
        return {}
      }
      if (!this.#offsets.has(handle)) return { data: '', eof: true }
      const value = resources.get(handle)
      const start = params.offset ?? this.#offsets.get(handle)
      const data = value.slice(start, start + (params.size ?? value.length))
      this.#offsets.set(handle, start + data.length)
      return { data, eof: !data }
    }
    if (enabled('storage-inspection')) {
      if (method === 'DOMStorage.enable') {
        storage.add(this)
        return {}
      }
      if (method === 'DOMStorage.disable') {
        storage.delete(this)
        return {}
      }
      if (method === 'DOMStorage.getDOMStorageItems') {
        const store = stores.get(params.storageId?.isLocalStorage)
        if (!store) throw commandError('Storage not found')
        return { entries: [...store] }
      }
    }
    throw commandError("'" + method + "' wasn't found", -32601)
  }
}
