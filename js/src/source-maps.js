import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping'
import path from 'path-browserify'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { pathModules } from './paths'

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

function copyPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) invalidArgumentType('payload', 'of type object', payload)
  const copy = { ...payload }
  for (const [key, value] of Object.entries(copy)) {
    if (Array.isArray(value)) copy[key] = value.slice()
  }
  return copy
}

const digits = new Uint8Array(128)
for (const [index, digit] of Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/').entries()) {
  digits[digit.charCodeAt(0)] = index
}

// 每个分区有独立的 VLQ 累计位置。只有首行使用列偏移，其后各行从第 0 列重新计数。
function appendMappings(output, payload, line, column) {
  const { sources, names, mappings } = payload
  if (sources == null) throw new TypeError('Cannot read properties of ' + sources + " (reading 'length')")
  if (mappings == null) throw new TypeError('String.prototype.charAt called on null or undefined')
  const text = String(mappings)
  let cursor = 0
  let source = 0
  let originalLine = 0
  let originalColumn = 0
  let name = 0
  const separator = () => text[cursor] === ',' || text[cursor] === ';'
  function delta() {
    let encoded = 0
    for (let shift = 0; ; shift += 5) {
      const digit = digits[text.charCodeAt(cursor++)]
      encoded |= (digit & 31) << shift
      if (!(digit & 32)) break
    }
    // 有符号 VLQ 的负零编码代表 int32 的最小值。
    const magnitude = encoded >>> 1
    return encoded & 1 ? -magnitude || -2147483648 : magnitude
  }
  while (cursor < text.length) {
    if (text[cursor] === ';') {
      cursor++
      line++
      column = 0
      continue
    }
    if (text[cursor] === ',') cursor++
    column += delta()
    const entry = {
      generatedLine: line, generatedColumn: column, originalSource: undefined,
      originalLine: undefined, originalColumn: undefined, name: undefined,
    }
    // Node 24 以显式分隔符识别无源段，末尾省略的增量按 0 读取。
    if (!separator()) {
      source += delta()
      originalLine += delta()
      originalColumn += delta()
      entry.originalSource = sources[source]
      entry.originalLine = originalLine
      entry.originalColumn = originalColumn
      if (!separator()) {
        name += delta()
        entry.name = names?.[name]
      }
    }
    output.push(entry)
  }
}

export class SourceMap {
  #payload
  #lengths
  #entries = []
  constructor(payload, { lineLengths } = {}) {
    this.#payload = copyPayload(payload)
    const { sections } = this.#payload
    if (sections) {
      for (let i = 0; i < sections.length; i++) {
        const { map, offset } = sections[i]
        appendMappings(this.#entries, map, offset.line, offset.column)
      }
    } else appendMappings(this.#entries, this.#payload, 0, 0)
    this.#entries.sort((a, b) => a.generatedLine - b.generatedLine || a.generatedColumn - b.generatedColumn)
    if (Array.isArray(lineLengths) && lineLengths.length) this.#lengths = lineLengths
  }
  get payload() {
    return copyPayload(this.#payload)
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
      if (line < entry.generatedLine || (line === entry.generatedLine && column < entry.generatedColumn)) high = mid
      else low = mid + 1
    }
    return { ...this.#entries[low - 1] }
  }
  findOrigin(line, column) {
    const entry = this.findEntry(line - 1, column - 1)
    if (entry.originalSource === undefined || entry.originalLine === undefined || entry.originalColumn === undefined ||
        entry.generatedLine === undefined || entry.generatedColumn === undefined) return {}
    return {
      name: entry.name, fileName: entry.originalSource,
      lineNumber: entry.originalLine + line - entry.generatedLine,
      columnNumber: entry.originalColumn + column - entry.generatedColumn,
    }
  }
}
constructorNames({ SourceMap })

export function findSourceMap(file) {
  if (typeof file !== 'string' || file.startsWith('node:') || !support.nodeModules && file.includes('/node_modules/')) return
  try {
    const key = file.startsWith('file:') ? pathModules.url.fileURLToPath(file) : path.resolve(file)
    const item = registered.get(key) ?? maps.get(file)
    if (item) return item.view ??= new SourceMap(item.payload, { lineLengths: item.lengths })
  } catch {
    // 损坏的映射或无效文件 URL 不影响模块和普通堆栈。
  }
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
      return {
        __proto__: null, functionName: entry.name || functionName, scriptName: entry.originalSource,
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
      // 只有模块加载器具备基准 URL，直接构造 SourceMap 时不能改写调用方的原始来源。
      const baseURL = pathModules.url.pathToFileURL(base)
      payload.sources = payload.sources.map(name => {
        const original = (payload.sourceRoot || '') + name
        return path.isAbsolute(original) ? pathModules.url.pathToFileURL(original).href : new URL(original, baseURL).href
      })
      payload.sourceRoot = ''
      const map = new TraceMap(payload)
      const annotation = '\n//# sourceURL=' + url
      const text = !url.startsWith('file:') && source.endsWith(annotation) ? source.slice(0, -annotation.length) : source
      const item = { map, offset, payload, lengths: text.split(/[\n\u2028\u2029]/).map(line => line.length) }
      maps.set(url, item)
      registered.set(file, item)
    }
  } catch {
    // 无效的映射不应阻止原脚本执行。
  }
}
