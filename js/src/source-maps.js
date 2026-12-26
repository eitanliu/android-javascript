import { AnyMap, TraceMap, decodedMappings, originalPositionFor } from '@jridgewell/trace-mapping'
import path from 'path-browserify'
import { invalidArgumentType } from './platform-operations'

const maps = new Map()
const registered = new Map()
const scriptLocations = new Map()
let support = Object.freeze({ __proto__: null, enabled: false, nodeModules: false, generatedCode: false })

export function getSourceMapsSupport() {
  return support
}

export function setSourceMapsSupport(enabled, options = {}) {
  if (typeof enabled !== 'boolean') invalidArgumentType('enabled', 'of type boolean', enabled)
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalidArgumentType('options', 'of type object', options)
  const { nodeModules = false, generatedCode = false } = options
  for (const [key, value] of Object.entries({ nodeModules, generatedCode })) {
    if (typeof value !== 'boolean') invalidArgumentType('options.' + key, 'of type boolean', value)
  }
  support = Object.freeze({ __proto__: null, enabled, nodeModules, generatedCode })
  if (enabled && Error.prepareStackTrace == null) Error.prepareStackTrace = format
}

// 行列均从零开始。映射段可以跨过空行，查找不超过请求位置的最后一段。
export class SourceMap {
  #payload
  #lengths
  #entries = []
  constructor(payload, { lineLengths } = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) invalidArgumentType('payload', 'of type object', payload)
    this.#payload = structuredClone(payload)
    if (Array.isArray(lineLengths) && lineLengths.length) this.#lengths = lineLengths.slice()
    const map = new AnyMap(this.#payload)
    decodedMappings(map).forEach((segments, line) => {
      for (const [column, source, originalLine = 0, originalColumn = 0, name] of segments) {
        this.#entries.push({
          generatedLine: line, generatedColumn: column, originalSource: map.sources[source],
          originalLine, originalColumn, name: map.names[name],
        })
      }
    })
  }
  get payload() {
    return structuredClone(this.#payload)
  }
  get lineLengths() {
    return this.#lengths?.slice()
  }
  findEntry(line, column) {
    let low = 0
    let high = this.#entries.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      const entry = this.#entries[mid]
      if (entry.generatedLine < line || (entry.generatedLine === line && entry.generatedColumn <= column)) low = mid + 1
      else high = mid
    }
    return { ...this.#entries[low - 1] }
  }
  findOrigin(line, column) {
    const entry = this.findEntry(line - 1, column - 1)
    if (entry.originalSource === undefined) return {}
    return {
      name: entry.name, fileName: entry.originalSource,
      lineNumber: entry.originalLine + line - entry.generatedLine,
      columnNumber: entry.originalColumn + column - entry.generatedColumn,
    }
  }
}

export function findSourceMap(file) {
  if (typeof file !== 'string') return
  const item = registered.get(file) ?? maps.get(file)
  if (item) return item.view ??= new SourceMap(item.payload, { lineLengths: item.lengths })
}

// Function 和 AsyncFunction 插入的包装行只用于引擎定位。公开位置以模块源码为起点。
export function callSiteLocation(site, mapped) {
  const url = site.getScriptNameOrSourceURL?.() ?? site.getFileName()
  const location = scriptLocations.get(url)
  const name = site.getFunctionName() ?? ''
  const wrapper = location && name === 'eval' && site.isEval?.() && site.getEnclosingLineNumber?.() <= location.offset
  const functionName = wrapper ? '' : name
  const lineNumber = (site.getLineNumber() ?? 0) - (location?.offset ?? 0)
  const columnNumber = site.getColumnNumber() ?? 0
  if (mapped && location && lineNumber > 0 && columnNumber > 0) {
    const entry = findSourceMap(url)?.findEntry(lineNumber - 1, columnNumber - 1)
    if (entry?.originalSource) {
      const map = maps.get(url).map
      const original = map.resolvedSources[map.sources.indexOf(entry.originalSource)] ?? entry.originalSource
      const source = original.startsWith('/') ? new URL('file://' + original).href : original
      return {
        __proto__: null, functionName: entry.name || functionName, scriptName: source,
        lineNumber: entry.originalLine + 1, column: entry.originalColumn + 1, columnNumber: entry.originalColumn + 1,
      }
    }
  }
  const scriptName = location?.file ?? site.getFileName() ?? ''
  // 公开的 V8 CallSite 通常没有脚本编号，不以路径、序号或哈希替代。
  const frame = { __proto__: null, functionName }
  if (typeof site.getScriptId === 'function') frame.scriptId = String(site.getScriptId())
  return Object.assign(frame, { scriptName, lineNumber, columnNumber, column: columnNumber })
}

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
  return [header, ...sites.map(site => '    at ' + (support.enabled ? lookup(site) : String(site)))].join('\n')
}

export function installSourceMaps(process) {
  if (Error.prepareStackTrace == null) {
    Object.defineProperty(Error, 'prepareStackTrace', { value: format, configurable: true, writable: true })
  }
  Object.defineProperty(process, 'sourceMapsEnabled', {
    enumerable: true, configurable: true, get: () => support.enabled,
  })
  process.setSourceMapsEnabled = value => setSourceMapsSupport(value, { nodeModules: value, generatedCode: value })
}

// 只使用模块表内的本地映射或内联 JSON。外部地址不会产生网络或宿主目录请求。
export function registerMap(source, file, url, offset, files) {
  scriptLocations.set(url, { file: url.startsWith('file:') ? url : file, offset })
  maps.delete(url)
  registered.delete(file)
  if (!support.enabled || (!support.nodeModules && file.includes('/node_modules/'))) return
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
    if (contents) {
      const payload = JSON.parse(contents)
      const map = new TraceMap(payload, base)
      const item = { map, offset, payload, lengths: source.split(/\r?\n/).map(line => line.length) }
      maps.set(url, item)
      registered.set(file, item)
    }
  } catch {
    // 无效的映射不应阻止原脚本执行。
  }
}
