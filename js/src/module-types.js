import { Parser } from 'acorn'
import { tsPlugin } from '@sveltejs/acorn-typescript'
import { invalidArgumentType } from './platform-operations'
import { alternateCall } from './host-sync'
import { inspect } from 'node-inspect-extracted'

let TypeScriptParser
const declarations = new Set(['TSTypeAliasDeclaration', 'TSInterfaceDeclaration', 'TSDeclareFunction', 'TSIndexSignature'])
const annotations = new Set(['TSTypeAnnotation', 'TSTypeParameterDeclaration', 'TSTypeParameterInstantiation'])
const unsupported = {
  TSEnumDeclaration: 'enum',
  TSImportEqualsDeclaration: 'import equals declaration',
  TSExportAssignment: 'export assignment',
  TSParameterProperty: 'parameter property',
  TSModuleDeclaration: 'namespace declaration',
}
const modifiers = new Set(['abstract', 'private', 'protected', 'public', 'readonly', 'override'])

function reject(message) {
  throw Object.assign(new SyntaxError(message), { code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' })
}

function typeOnly(node) {
  if (!node) return false
  if (node.declare || declarations.has(node.type)) return true
  if (node.type === 'ImportDeclaration') return node.importKind === 'type'
  if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration' || node.type === 'ExportAllDeclaration') {
    return node.exportKind === 'type' || typeOnly(node.declaration)
  }
  if (node.type === 'TSModuleDeclaration') {
    return node.body?.type === 'TSModuleBlock' && node.body.body.every(typeOnly)
  }
  return false
}

// 与原生 strip 的空白编码一致，同时保持 UTF-8 字节偏移、UTF-16 列号及原换行。
function blank(text) {
  let result = ''
  for (const character of text) {
    const cp = character.codePointAt(0)
    if (cp === 10 || cp === 13) result += character
    else if (cp < 128) result += ' '
    else if (cp < 2048) result += '\u00a0'
    else if (cp < 65536) result += '\u2002'
    else result += ' \ufeff'
  }
  return result
}

function strip(code) {
  // 类型导出可能没有运行期绑定。等擦除后由普通 JS 解析器检查剩余的本地导出。
  TypeScriptParser ??= Parser.extend(tsPlugin(), Base => class extends Base {
    checkLocalExport() {}
  })
  const tokens = []
  const options = { ecmaVersion: 'latest', sourceType: 'module', locations: true }
  const tree = TypeScriptParser.parse(code, { ...options, preserveParens: true, onToken: tokens })
  const edits = []
  function erase(start, end, semicolon = false) {
    edits.push({ start, end, semicolon })
  }

  // 只在解析器给出的语法节点边界内定位修饰符和逗号，保留字符串、属性名和运行期表达式。
  function at(offset) {
    let low = 0
    let high = tokens.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (tokens[mid].start < offset) low = mid + 1
      else high = mid
    }
    return low
  }

  function token(start, end, name) {
    for (let i = at(start); i < tokens.length && tokens[i].start < end; i++) {
      const item = tokens[i]
      if (code.slice(item.start, item.end) === name) return item
    }
  }

  function removeItem(node) {
    const next = tokens[at(node.end)]
    erase(node.start, next?.type.label === ',' ? next.end : node.end)
  }

  function removeMarker(node, marker) {
    const from = node.key?.end ?? node.start
    const end = node.typeAnnotation?.start ?? node.value?.start ?? node.end
    const mark = token(from, end, marker)
    if (mark) erase(mark.start, mark.end)
  }

  function visit(node) {
    if (typeOnly(node)) {
      const previous = tokens[at(node.start) - 1]
      const next = tokens[at(node.end)]
      // 移除整条声明后需防止下一行的调用、索引等粘到上一条表达式。
      const separate = previous && previous.type.label !== ';' && next && '([+-/`'.includes(code[next.start])
      erase(node.start, node.end, separate)
      return
    }
    if (node.type === 'ImportSpecifier' || node.type === 'ExportSpecifier') {
      if (node.importKind === 'type' || node.exportKind === 'type') removeItem(node)
      return
    }
    if (annotations.has(node.type)) {
      erase(node.start, node.end)
      return
    }
    if (node.type === 'TSAsExpression' || node.type === 'TSSatisfiesExpression') {
      visit(node.expression)
      erase(node.expression.end, node.end)
      return
    }
    if (node.type === 'TSNonNullExpression') {
      visit(node.expression)
      erase(node.end - 1, node.end)
      return
    }
    if (node.type === 'TSTypeAssertion') {
      reject("The angle-bracket syntax for type assertions, `<T>expr`, is not supported in type strip mode. Instead, use the 'as' syntax: `expr as T`.")
    }
    if (unsupported[node.type]) reject('TypeScript ' + unsupported[node.type] + ' is not supported in strip-only mode')
    if (node.type.startsWith('TS') && node.type !== 'TSInstantiationExpression') {
      reject('Unsupported TypeScript syntax: ' + node.type)
    }
    if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
      if (node.abstract) {
        const word = token(node.start, node.body.start, 'abstract')
        if (word) erase(word.start, word.end)
      }
      if (node.implements?.length) {
        const first = node.implements[0]
        const keyword = tokens[at(first.start) - 1]
        if (code.slice(keyword.start, keyword.end) !== 'implements') reject('Unsupported implements clause')
        erase(keyword.start, node.implements.at(-1).end)
      }
    }
    if (node.type === 'PropertyDefinition' || node.type === 'MethodDefinition') {
      if (node.abstract || node.value?.type === 'TSDeclareMethod') {
        erase(node.start, node.end)
        return
      }
      for (let i = at(node.start); i < tokens.length && tokens[i].start < node.key.start; i++) {
        const item = tokens[i]
        if (modifiers.has(code.slice(item.start, item.end))) erase(item.start, item.end)
      }
      if (node.optional) removeMarker(node, '?')
      if (node.definite) removeMarker(node, '!')
    }
    if (node.type === 'VariableDeclarator' && node.definite) removeMarker(node.id, '!')
    if (node.type === 'Identifier' && node.optional) removeMarker(node, '?')
    const receiver = node.params?.[0]
    if (receiver?.type === 'Identifier' && receiver.name === 'this') removeItem(receiver)
    for (const [key, value] of Object.entries(node)) {
      if (key === 'implements') continue
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) visit(child)
      } else if (value?.type) visit(value)
    }
  }

  visit(tree)
  let cursor = 0
  let result = ''
  for (const { start, end, semicolon } of edits.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (cursor >= end) continue
    result += code.slice(cursor, start)
    const padding = blank(code.slice(Math.max(cursor, start), end))
    result += semicolon ? ';' + padding.slice(1) : padding
    cursor = end
  }
  result += code.slice(cursor)
  Parser.parse(result, options)
  return result
}

let transformSync
let warned = false

// 引导阶段只安装调用点映射。首次实际转换时才读取并初始化同一会话的 Amaro 和 SWC。
export function installTypeScript(request) {
  let initializing
  async function read(name) {
    const token = await request('runtimeData', [name]).promise
    return android.consumeNamedDataAsArrayBuffer(token)
  }
  async function initialize() {
    const [source, bytes] = await Promise.all([read('amaro.js'), read('amaro.wasm')])
    const module = { exports: {} }
    const load = new Function('module', 'require', 'amaroBytes', new TextDecoder().decode(new Uint8Array(source)))
    load(module, name => {
      if (name === 'util') return { TextEncoder, TextDecoder }
      if (name === 'node:buffer') return { Buffer }
      throw new Error('Unexpected Amaro dependency: ' + name)
    }, bytes)
    transformSync = module.exports.transformSync
  }
  function ready() {
    return initializing ??= initialize().catch(error => {
      initializing = undefined
      throw error
    })
  }
  alternateCall(stripTypeScriptTypes, (code, options = {}) => processTypes(code, options, ready))
}

function transform(code, sourceMap, filename) {
  let result
  try {
    result = transformSync(code, { mode: 'transform', sourceMap, filename })
  } catch (failure) {
    if (!['InvalidSyntax', 'UnsupportedSyntax'].includes(failure?.code)) throw failure
    const error = new SyntaxError(failure.message)
    error.code = failure.code === 'InvalidSyntax' ? 'ERR_INVALID_TYPESCRIPT_SYNTAX' : 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'
    Object.defineProperty(error, 'toString', {
      configurable: true, writable: true,
      value() { return this.name + ' [' + this.code + ']: ' + this.message },
    })
    error.stack = failure.filename + ':' + failure.startLine + '\n' + failure.snippet + '\n' +
      error.stack.replace(/^SyntaxError:/, 'SyntaxError [' + error.code + ']:')
    throw error
  }
  if (result.map) {
    return result.code + '\n\n//# sourceMappingURL=data:application/json;base64,' + Buffer.from(result.map).toString('base64')
  }
  return filename ? result.code + '\n\n//# sourceURL=' + filename : result.code
}

function processTypes(code, options, ready) {
  if (!warned) {
    warned = true
    process.emitWarning('stripTypeScriptTypes is an experimental feature and might change at any time', 'ExperimentalWarning')
  }
  if (typeof code !== 'string') invalidArgumentType('code', 'of type string', code)
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalidArgumentType('options', 'of type object', options)
  const { sourceMap = false, sourceUrl = '', mode = 'strip' } = options
  if (mode !== 'strip' && mode !== 'transform') {
    throw Object.assign(new TypeError("The property 'options.mode' must be one of: 'strip', 'transform'. Received " +
      inspect(mode)), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  if (typeof sourceMap !== 'boolean') invalidArgumentType('options.sourceMap', 'of type boolean', sourceMap)
  if (typeof sourceUrl !== 'string') invalidArgumentType('options.sourceUrl', 'of type string', sourceUrl)
  if (mode === 'transform') {
    if (transformSync) return transform(code, sourceMap, sourceUrl)
    if (ready) return ready().then(() => transform(code, sourceMap, sourceUrl))
    throw Object.assign(new Error('TypeScript transformation requires a supported initial call site'), {
      code: 'ERR_SYNC_CALL_UNSUPPORTED',
    })
  }
  if (sourceMap) {
    throw Object.assign(new TypeError("The property 'options.sourceMap' must be one of: false, undefined. Received true"), {
      code: 'ERR_INVALID_ARG_VALUE',
    })
  }
  return stripSource(code, sourceUrl)
}

export function stripTypeScriptTypes(code, options = {}) {
  return processTypes(code, options)
}

function stripSource(code, sourceUrl) {
  try {
    const out = strip(code)
    return sourceUrl ? out + '\n\n//# sourceURL=' + sourceUrl : out
  } catch (error) {
    if (error instanceof SyntaxError && !error.code) error.code = 'ERR_INVALID_TYPESCRIPT_SYNTAX'
    throw error
  }
}

export function typeScriptFile(filename) {
  return filename?.endsWith('.ts') || filename?.endsWith('.mts') || filename?.endsWith('.cts')
}

// 仅缓存当前会话中每个模块最近一次成功擦除的结果。内存卷覆盖文件后必须比较原文。
export function typeScriptLoader() {
  const compiled = new Map()
  return function compile(file, source) {
    if (source === undefined) return
    if (file.split('/').includes('node_modules')) {
      throw Object.assign(new Error('Stripping types is currently unsupported for files under node_modules, for "' + file + '"'), {
        code: 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING',
      })
    }
    const previous = compiled.get(file)
    if (previous?.source === source) return previous.code
    const code = stripSource(source)
    compiled.set(file, { source, code })
    return code
  }
}
