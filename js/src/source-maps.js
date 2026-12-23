import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping'
import path from 'path-browserify'

const maps = new Map()
let enabled = false

function lookup(site) {
  const generated = String(site)
  const name = site.getScriptNameOrSourceURL?.() ?? site.getFileName?.()
  const item = maps.get(name)
  if (!item) return generated
  const line = site.getLineNumber()
  const column = site.getColumnNumber()
  if (line <= item.offset || column < 1) return generated
  try {
    const original = originalPositionFor(item.map, { line: line - item.offset, column: column - 1 })
    if (!original.source) return generated
    const source = original.source + ':' + original.line + ':' + (original.column + 1)
    return generated.replace(name + ':' + line + ':' + column, () => source)
  } catch {
    return generated
  }
}

function format(error, sites) {
  const header = Error.prototype.toString.call(error)
  return [header, ...sites.map(site => '    at ' + (enabled ? lookup(site) : String(site)))].join('\n')
}

export function installSourceMaps(process) {
  if (Error.prepareStackTrace == null) {
    Object.defineProperty(Error, 'prepareStackTrace', { value: format, configurable: true, writable: true })
  }
  Object.defineProperty(process, 'sourceMapsEnabled', {
    enumerable: true, configurable: true, get: () => enabled,
  })
  process.setSourceMapsEnabled = value => {
    if (typeof value !== 'boolean') {
      throw Object.assign(new TypeError('Expected a boolean'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    enabled = value
    if (value && Error.prepareStackTrace == null) Error.prepareStackTrace = format
  }
}

// 只使用模块表内的本地映射或内联 JSON。外部地址不会产生网络或宿主目录请求。
export function registerMap(source, file, url, offset, files) {
  maps.delete(url)
  if (!enabled) return
  const mapping = [...source.matchAll(/^\s*\/\/[#@]\s*sourceMappingURL=(\S+)/gm)].at(-1)?.[1]
  if (!mapping) return
  try {
    let contents
    let base = file
    if (/^data:application\/json[;,]/i.test(mapping)) {
      const comma = mapping.indexOf(',')
      if (comma < 0) return
      const data = mapping.slice(comma + 1)
      contents = /;base64$/i.test(mapping.slice(0, comma)) ? Buffer.from(data, 'base64').toString() : decodeURIComponent(data)
    } else {
      if (mapping.includes(':') || mapping.startsWith('//')) return
      base = path.resolve(path.dirname(file), decodeURIComponent(mapping))
      contents = files.get(base)
    }
    if (contents && contents.length <= 1024 * 1024) {
      const map = new TraceMap(contents, base)
      if (maps.size >= 256) maps.delete(maps.keys().next().value)
      maps.set(url, { map, offset })
    }
  } catch {
    // 无效的映射不应阻止原脚本执行。
  }
}
