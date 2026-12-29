import { MIMEType } from 'whatwg-mimetype'
import { percentDecodeString } from 'whatwg-url'
import { copyBlob } from './blob'

// 每个 isolate 单独持有对象引用。撤销只移除标识，已取得的 Blob 和响应仍然可读。
const objects = new Map()

function objectPath(value) {
  const text = `${value}`
  try {
    return new URL(text).pathname
  } catch {
    return ''
  }
}

export function createObjectURL(value) {
  if (!(value instanceof Blob)) {
    throw Object.assign(new TypeError('Expected a Blob'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  const key = crypto.randomUUID()
  objects.set(key, value)
  return 'blob:nodedata:' + key
}

export function revokeObjectURL(url) {
  if (!arguments.length) {
    throw Object.assign(new TypeError('The "url" argument must be specified'), { code: 'ERR_MISSING_ARGS' })
  }
  const path = objectPath(url)
  const parts = path.split(':')
  if (parts.length === 2) objects.delete(parts[1])
}

export function resolveObjectURL(url) {
  const path = objectPath(url)
  if (!path.startsWith('nodedata:')) return
  const blob = objects.get(path.slice('nodedata:'.length))
  if (blob) return copyBlob(blob)
}

function failed(message = 'failed to fetch the data URL') {
  throw new TypeError('fetch failed', { cause: new Error(message) })
}

function dataResponse(url, method) {
  const comma = url.indexOf(',')
  if (comma < 0) failed()
  let type = url.slice(5, comma).trim()
  let body = percentDecodeString(url.slice(comma + 1))
  if (/; *base64$/i.test(type)) {
    type = type.slice(0, type.lastIndexOf(';'))
    try {
      body = Buffer.from(atob(Buffer.from(body).toString('latin1')), 'latin1')
    } catch {
      failed()
    }
  }
  if (type.startsWith(';')) type = 'text/plain' + type
  const mime = MIMEType.parse(type)?.toString() ?? 'text/plain;charset=US-ASCII'
  return { body: method === 'HEAD' ? null : body, status: 200, statusText: 'OK', headers: { 'content-type': mime } }
}

function blobResponse(url, request) {
  if (request.method !== 'GET') failed('invalid method')
  if (new URL(url).search) failed('NetworkError when attempting to fetch resource.')
  const blob = resolveObjectURL(url)
  if (!blob) failed('invalid method')
  const headers = { 'content-type': blob.type, 'content-length': String(blob.size) }
  const range = request.headers.get('range')
  if (range === null) return { body: blob, status: 200, statusText: 'OK', headers }
  const match = /^bytes[ \t]*=[ \t]*(\d*)[ \t]*-[ \t]*(\d*)$/.exec(range)
  if (!match || (!match[1] && !match[2])) failed()
  // Node 24 按单一字节范围解析。省略末位时，非零起点会在补齐末位前被判为无效。
  if (Number(match[1]) > Number(match[2])) failed()
  const start = match[1] ? Number(match[1]) : blob.size - Number(match[2])
  if (match[1] && start >= blob.size) failed("Range start is greater than the blob's size.")
  const end = match[1] && match[2] ? Math.min(Number(match[2]), blob.size - 1) : blob.size - 1
  const body = blob.slice(start, end + 1, blob.type)
  headers['content-length'] = String(body.size)
  headers['content-range'] = 'bytes ' + start + '-' + end + '/' + blob.size
  return { body, status: 206, statusText: 'Partial Content', headers }
}

export function localResponse(request) {
  const url = request.url.split('#', 1)[0]
  const result = url.startsWith('data:') ? dataResponse(url, request.method) : blobResponse(url, request)
  return { ...result, url }
}
