import { parse } from 'acorn'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { alternateCall, hostMethod, hostOperation } from './host-sync'
import { contextValues, prepareRealm } from './vm-values'
import { contextPorts } from './vm-ports'

// 仅 runInThisContext 使用当前全局环境。新上下文交给独立的系统 isolate。
const evaluate = globalThis.eval
const programs = new WeakMap()
const parsedScripts = new Map()
const constants = Object.freeze({
  __proto__: null,
  USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol('vm_dynamic_import_main_context_default'),
  DONT_CONTEXTIFY: Symbol('vm_context_no_contextify'),
})

function unsupported(feature) {
  throw Object.assign(new Error('The system engine cannot provide ' + feature), { code: 'ERR_METHOD_NOT_IMPLEMENTED' })
}

function object(value, name, arrays = false) {
  if (!value || typeof value !== 'object' || (!arrays && Array.isArray(value))) {
    invalidArgumentType(name, 'of type object', value)
  }
}

function check(value, type, name) {
  if (value !== undefined && typeof value !== type) invalidArgumentType('options.' + name, 'of type ' + type, value)
}

function integer(value, name, min, max) {
  check(value, 'number', name)
  if (value === undefined) return
  if (!Number.isInteger(value) || value < min || value > max) {
    const expected = Number.isInteger(value) ? '>= ' + min + ' && <= ' + max : 'an integer'
    throw Object.assign(new RangeError('The value of "options.' + name + '" is out of range. It must be ' +
      expected + '. Received ' + value), { code: 'ERR_OUT_OF_RANGE' })
  }
}

function validateCache(cachedData, produceCachedData) {
  if (cachedData !== undefined && !ArrayBuffer.isView(cachedData)) {
    invalidArgumentType('options.cachedData', 'an instance of Buffer, TypedArray, or DataView', cachedData)
  }
  check(produceCachedData, 'boolean', 'produceCachedData')
}

function validateImport(loader) {
  if (loader === undefined) return
  if (loader !== constants.USE_MAIN_CONTEXT_DEFAULT_LOADER && typeof loader !== 'function') {
    invalidArgumentType('options.importModuleDynamically', 'of type function', loader)
  }
  unsupported('vm dynamic import hooks')
}

function sourceLabel(filename) {
  if (!filename) return ''
  return '\n//# sourceURL=' + filename.replace(/[\r\n\u2028\u2029]/g, encodeURIComponent)
}

function runOptions(options) {
  if (options === undefined) return
  object(options, 'options')
  integer(options.timeout, 'timeout', 1, 0xffffffff)
  check(options.displayErrors, 'boolean', 'displayErrors')
  check(options.breakOnSigint, 'boolean', 'breakOnSigint')
  if (options.breakOnSigint) unsupported('SIGINT interruption')
}

// AndroidX 不导出 V8 字节码。Buffer 标识本会话已解析的源码、声明和注释，不包含可执行代码。
function cacheBytes(parsed) {
  if (!parsed.key) {
    parsed.key = 'AJS1:' + crypto.randomUUID()
    parsedScripts.set(parsed.key, parsed)
  }
  return Buffer.from(parsed.key)
}

function parseScript(source) {
  const comments = []
  const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'script', onComment: comments })
  const parsed = { source, statements: body, bindings: globalVariables(body) }
  for (const item of comments) {
    if (item.type !== 'Line') continue
    const match = /^[#@]\s+(sourceURL|sourceMappingURL)=\s*([^\s'"]+)\s*$/.exec(item.value)
    if (match) parsed[match[1] === 'sourceURL' ? 'sourceURL' : 'sourceMapURL'] = match[2]
  }
  return parsed
}

// Node 从脚本基类继承缓存导出方法。这里仍使用当前会话的解析记录。
class ContextifyScript {
  createCachedData() {
    const program = programs.get(this)
    if (!program) invalidArgumentType('this', 'an instance of vm.Script', this)
    return cacheBytes(program.parsed)
  }
}
Object.defineProperty(ContextifyScript.prototype, 'createCachedData', { enumerable: true })

class Script extends ContextifyScript {
  #source

  constructor(code, options = {}) {
    super()
    const source = `${code}`
    if (typeof options === 'string') options = { filename: options }
    object(options, 'options')
    // 与 Script 的解构顺序一致，每项只读取一次，随后再校验参数。
    const { filename, lineOffset, columnOffset, cachedData, produceCachedData, importModuleDynamically } = options
    check(filename, 'string', 'filename')
    integer(lineOffset, 'lineOffset', -2147483648, 2147483647)
    integer(columnOffset, 'columnOffset', -2147483648, 2147483647)
    validateCache(cachedData, produceCachedData)
    validateImport(importModuleDynamically)
    let parsed
    if (cachedData !== undefined) {
      const bytes = Buffer.from(cachedData.buffer, cachedData.byteOffset, cachedData.byteLength)
      const entry = parsedScripts.get(bytes.toString('latin1'))
      if (entry?.source === source) parsed = entry
      this.cachedDataRejected = !parsed
    }
    parsed ??= parseScript(source)
    if (produceCachedData) {
      this.cachedData = cacheBytes(parsed)
      this.cachedDataProduced = true
    }
    this.sourceURL = parsed.sourceURL
    this.sourceMapURL = parsed.sourceMapURL
    this.#source = source + (this.sourceURL ? '' : sourceLabel(filename ?? 'evalmachine.<anonymous>'))
    // 入口可能先插入严格模式或全局声明。把首行的解释器指令改成等长注释，保持后续源码位置不变。
    programs.set(this, {
      code: this.#source.replace(/^#!/, '//'),
      parsed,
      statements: parsed.statements,
      bindings: parsed.bindings,
    })
  }

  runInThisContext(options) {
    runOptions(options)
    if (options?.timeout !== undefined) unsupported('per-script interruption')
    const { code, statements, bindings } = programs.get(this)
    if (bindings.length && !statements.some(node => node.directive === 'use strict')) {
      // 让引擎先完成整段语法检查与声明实例化，再锁定本次新建的全局属性。
      // 语法早错误不留下绑定，原已存在的可配置属性和局部声明保持不变。
      const fresh = bindings.filter(name => !Object.hasOwn(globalThis, name))
      if (fresh.length) {
        const properties = fresh.map(name =>
          '[' + JSON.stringify(name) + ']:{__proto__:null,writable:true,enumerable:true,configurable:false}')
        return evaluate('void ({}).constructor.defineProperties(this,{' + properties.join(',') + '});' + code)
      }
    }
    return evaluate(this.#source)
  }
}
constructorNames({ ContextifyScript, Script })

const callables = new WeakSet()
export const isContextFunction = value => callables.has(value)

function unsupportedContextCall() {
  throw Object.assign(new Error('Context function requires a supported script call site'), {
    code: 'ERR_SYNC_CALL_UNSUPPORTED',
  })
}

function compile(code, params, options, contexts, invoke) {
  if (typeof code !== 'string') invalidArgumentType('code', 'of type string', code)
  object(options, 'options')
  if (params === undefined) params = []
  if (!Array.isArray(params)) invalidArgumentType('params', 'an instance of Array', params)
  let invalidName = false
  for (const [index, name] of params.entries()) {
    if (typeof name !== 'string') invalidArgumentType('params[' + index + ']', 'of type string', name)
    if (!/^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(name)) invalidName = true
  }
  // compileFunction 先取列偏移再取行偏移，其余选项也在验证前读取。
  const {
    filename, columnOffset, lineOffset, cachedData, produceCachedData,
    parsingContext, contextExtensions = [], importModuleDynamically,
  } = options
  check(filename, 'string', 'filename')
  integer(columnOffset, 'columnOffset', -2147483648, 2147483647)
  integer(lineOffset, 'lineOffset', -2147483648, 2147483647)
  validateCache(cachedData, produceCachedData)
  if (parsingContext !== undefined && !contexts.has(parsingContext)) {
    invalidArgumentType('options.parsingContext', 'an instance of Context', parsingContext)
  }
  if (!Array.isArray(contextExtensions)) invalidArgumentType('options.contextExtensions', 'an instance of Array', contextExtensions)
  for (const [index, entry] of contextExtensions.entries()) object(entry, 'options.contextExtensions[' + index + ']')
  validateImport(importModuleDynamically)
  if (invalidName) throw new SyntaxError('Invalid function parameter name')
  const body = code + sourceLabel(filename)
  function finish(fn) {
    // Node 的函数封装在请求生成但拿不到缓存时仍复制未定义的产出标记。
    if (produceCachedData) fn.cachedDataProduced = undefined
    if (cachedData !== undefined) fn.cachedDataRejected = true
    return fn
  }
  if (parsingContext === undefined) return finish(compileBody(body, params, contextExtensions))
  if (!invoke) unsupportedContextCall()
  return invoke(parsingContext, { body, params, extensions: contextExtensions }).then(finish)
}

// 在所属引擎内执行，不捕获父会话的模块、对象或函数。
function compileBody(body, params, contextExtensions, Constructor = Function, define = Object.defineProperty) {
  // Function 独立解析形参与函数体，先完成语法检查，编译时不能运行用户代码。
  let fn = new Constructor(...params, body)
  if (contextExtensions.length) {
    const scopes = contextExtensions.map((_, index) => 'with(this[' + index + ']) {').join('')
    const factory = new Constructor(scopes + 'return function(' + params.join(',') + '){\n' + body +
      '\n}' + '}'.repeat(contextExtensions.length))
    fn = factory.call(contextExtensions)
  }
  define(fn, 'name', { value: '' })
  return fn
}

export const vm = {
  Script,
  createScript(code, options) {
    return new Script(code, options)
  },
  runInThisContext(code, options) {
    if (typeof options === 'string') options = { filename: options }
    return new Script(code, options).runInThisContext(options)
  },
  constants,
}

function contextOptions(options) {
  if (!options) return {}
  return {
    name: options.contextName,
    origin: options.contextOrigin,
    codeGeneration: options.contextCodeGeneration,
    microtaskMode: options.microtaskMode,
  }
}

// 间接 eval 创建的 var 可以删除，而普通脚本的全局 var 不可删除。先在子引擎的持久脚本中建立绑定，
// 再让该子引擎自己的非严格 eval 执行赋值。只遍历语句，不提升函数、类和静态块内的局部变量。
function globalVariables(statements) {
  const names = new Set()
  const strictReserved = new Set([
    'eval', 'arguments', 'implements', 'interface', 'let', 'package', 'private', 'protected', 'public', 'static', 'yield',
  ])
  function bind(pattern) {
    if (!pattern) return
    if (pattern.type === 'Identifier') {
      if (!strictReserved.has(pattern.name)) names.add(pattern.name)
    } else if (pattern.type === 'RestElement') bind(pattern.argument)
    else if (pattern.type === 'AssignmentPattern') bind(pattern.left)
    else if (pattern.type === 'ArrayPattern') pattern.elements.forEach(bind)
    else if (pattern.type === 'ObjectPattern') {
      for (const item of pattern.properties) bind(item.type === 'Property' ? item.value : item.argument)
    }
  }
  const pending = statements.slice()
  while (pending.length) {
    const node = pending.pop()
    if (!node) continue
    if (node.type === 'VariableDeclaration') {
      if (node.kind === 'var') for (const item of node.declarations) bind(item.id)
    } else if (node.type === 'BlockStatement') pending.push(...node.body)
    else if (node.type === 'IfStatement') pending.push(node.consequent, node.alternate)
    else if (node.type === 'TryStatement') pending.push(node.block, node.handler?.body, node.finalizer)
    else if (node.type === 'SwitchStatement') {
      for (const branch of node.cases) pending.push(...branch.consequent)
    } else if (node.type.endsWith('Statement') && node.body) {
      pending.push(node.body)
      if (node.init?.type === 'VariableDeclaration') pending.push(node.init)
      if (node.left?.type === 'VariableDeclaration') pending.push(node.left)
    }
  }
  for (const node of statements) if (node.type === 'FunctionDeclaration') bind(node.id)
  return [...names]
}

function lexicalDeclaration(code, node, helper) {
  const initializers = []
  function visit(pattern) {
    if (!pattern) return
    if (pattern.type === 'AssignmentPattern') {
      visit(pattern.left)
      initializers.push([pattern.right, pattern.left])
    } else if (pattern.type === 'ObjectPattern') {
      for (const item of pattern.properties) {
        if (item.computed) initializers.push([item.key])
        visit(item.value)
      }
    } else if (pattern.type === 'ArrayPattern') pattern.elements.forEach(visit)
  }
  for (const { id, init } of node.declarations) {
    visit(id)
    if (init) initializers.push([init, id])
  }
  let cursor = node.start
  const parts = []
  for (const [expression, id] of initializers) {
    let source = '(' + code.slice(expression.start, expression.end) + '\n)'
    if (id?.type === 'Identifier' && !expression.id && /(?:Function|Class)Expression$/.test(expression.type)) {
      // 使用计算属性的名称推断，保留匿名函数和类的 name，不改变自身的递归绑定语义。
      const key = JSON.stringify(id.name)
      source = '({[' + key + ']:' + source + '})[' + key + ']'
    }
    parts.push(code.slice(cursor, expression.start), helper, '.initialize(()=>', helper, '.evaluate(',
      JSON.stringify(source), '))')
    cursor = expression.end
  }
  parts.push(code.slice(cursor, node.end))
  return parts.join('')
}

// 声明和空语句不覆盖前一条语句的完成值。分支、循环和 try 则有自己的初始 undefined。
// 不进入函数或类的内部，也不把顶层词法声明包进函数或 try 块。
function contextSource(script, helper) {
  const program = programs.get(script)
  if (!program) invalidArgumentType('this', 'an instance of vm.Script', script)
  const { code, statements, bindings } = program
  const strict = statements.some(node => node.directive === 'use strict')
  const lexical = statements.some(node => node.type === 'ClassDeclaration' ||
    node.type === 'VariableDeclaration' && node.kind !== 'var')
  function replace(start, end, nodes) {
    const parts = []
    for (const node of nodes) {
      parts.push(code.slice(start, node.start), render(node))
      start = node.end
    }
    parts.push(code.slice(start, end))
    return parts.join('')
  }
  function render(statement) {
    let node = statement
    // 标签必须继续直接修饰原来的循环，避免改变 continue label 的目标。
    while (node.type === 'LabeledStatement') node = node.body
    const { start, end } = node
    const label = code.slice(statement.start, start)
    let body
    switch (node.type) {
      case 'ExpressionStatement':
        return label + helper + '.capture((' + code.slice(node.expression.start, node.expression.end) + '));'
      case 'BlockStatement':
        return label + replace(start, end, node.body)
      case 'IfStatement':
        body = replace(start, end, node.alternate ? [node.consequent, node.alternate] : [node.consequent])
        break
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      case 'WithStatement':
        body = replace(start, end, [node.body])
        break
      case 'SwitchStatement':
        body = replace(start, end, node.cases.flatMap(branch => branch.consequent))
        break
      case 'TryStatement': {
        body = 'try' + render(node.block)
        let cursor = node.block.end
        if (node.handler) {
          const block = node.handler.body
          body += code.slice(cursor, block.start + 1) + helper + '.capture();' +
            replace(block.start + 1, block.end, block.body)
          cursor = block.end
        }
        if (node.finalizer) {
          // 正常离开 finally 时恢复之前的结果；break、continue、throw 直接携带当前结果离开。
          const block = node.finalizer
          body += code.slice(cursor, block.start + 1) + helper + '.save(' + start + ');' +
            replace(block.start + 1, block.end - 1, block.body) + '\n;' + helper + '.restore(' + start + ');}'
        }
        break
      }
      default:
        return code.slice(statement.start, end)
    }
    return '{' + helper + '.capture();' + label + body + '}'
  }
  const parts = []
  const globals = strict || !bindings.length ? '' : 'var ' + bindings.join(',') + ';'
  if (!strict) {
    // 重复 eval 函数声明可能把已有的全局绑定改为可删除。使用已提升的 var 进行具名初始化，
    // 避免命名函数表达式的局部只读同名绑定。重声明时，只有最后一个函数体生效。
    const functions = new Map()
    for (const node of statements) {
      if (node.type !== 'FunctionDeclaration') continue
      const body = code.slice(node.start, node.id.start) + code.slice(node.id.end, node.end)
      functions.set(node.id.name, 'var ' + node.id.name + ' = ' + body + ';')
    }
    if (functions.size) parts.push(helper, '.evaluate(', JSON.stringify([...functions.values()].join('\n')), ');')
  }
  let cursor = 0
  for (const node of statements) {
    parts.push(code.slice(cursor, node.start))
    if (node.directive !== undefined) {
      parts.push(code.slice(node.start, node.end))
    } else if (!strict && node.type === 'FunctionDeclaration') {
      parts.push(';')
    } else if (!strict && lexical && node.type === 'VariableDeclaration' && node.kind !== 'var') {
      parts.push(lexicalDeclaration(code, node, helper))
    } else if (!strict && lexical && node.type === 'VariableDeclaration') {
      parts.push(';try{', helper, '.evaluate(', JSON.stringify(code.slice(node.start, node.end)),
        ')}catch(err){', helper, '.trap(err)}')
    } else if (node.type === 'VariableDeclaration') {
      // 只捕获初始化表达式的异常，声明本身留在全局。保留匿名函数的推断名称及直接 eval 的作用域。
      let start = node.start
      for (const { init } of node.declarations) {
        if (!init || /(?:Function|Class)Expression$/.test(init.type)) continue
        const expression = code.slice(init.start, init.end)
        if (/\beval\b/.test(expression)) continue
        parts.push(code.slice(start, init.start), helper, '.initialize(()=>(', expression, '))')
        start = init.end
      }
      parts.push(code.slice(start, node.end))
    } else if (node.type.endsWith('Declaration') || node.type === 'EmptyStatement') {
      parts.push(code.slice(node.start, node.end))
    } else {
      const statement = render(node)
      parts.push(';try{', !strict && lexical ? helper + '.evaluate(' + JSON.stringify(statement) + ')' : statement,
        '\n}catch(err){', helper, '.trap(err)}')
    }
    cursor = node.end
  }
  parts.push(code.slice(cursor), '\n;', helper, program.repl ? '.finish(true)' : '.finish()')
  // 系统求值入口会强制严格模式。普通脚本用子上下文自己的间接 eval，顶层词法声明仍留在持久脚本环境。
  const source = parts.join('')
  return globals + (strict || lexical ? source : helper + '.evaluate(' + JSON.stringify(source) + ')')
}

const errorTypes = { Error, TypeError, SyntaxError, ReferenceError, RangeError, URIError, EvalError }

function contextError(details) {
  const Type = Object.hasOwn(errorTypes, details.name) ? errorTypes[details.name] : Error
  const error = new Type(details.message)
  if (details.code !== undefined) error.code = details.code
  if (typeof details.stack === 'string') error.stack = details.stack
  return error
}

function nativeError(error) {
  if (error.code) return error
  const match = /(?:^|\s)(TypeError|SyntaxError|ReferenceError|RangeError|URIError|EvalError|Error):\s*([^\n]*)/.exec(error.message)
  return match ? contextError({ name: match[1], message: match[2], stack: error.message }) : error
}

// 每个宿主会话初始化一次。REPL 只持有自己创建的上下文，释放接口不挂到公开的 node:vm 对象上。
export let createReplContext

export function createVM(request) {
  prepareRealm(globalThis)
  const contexts = new WeakMap()
  let sequence = 0
  const close = id => request('context', ['close', id]).promise.catch(() => {})
  const registry = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry(close) : undefined

  function isContext(value) {
    object(value, 'object', true)
    return contexts.has(value)
  }

  function createContext(sandbox = {}, options = {}) {
    if (sandbox === constants.DONT_CONTEXTIFY) unsupported('direct references to another global object')
    if (isContext(sandbox)) return sandbox
    object(options, 'options')
    check(options.name, 'string', 'name')
    check(options.origin, 'string', 'origin')
    if (options.codeGeneration !== undefined) {
      object(options.codeGeneration, 'options.codeGeneration')
      const { strings = true, wasm = true } = options.codeGeneration
      check(strings, 'boolean', 'codeGeneration.strings')
      check(wasm, 'boolean', 'codeGeneration.wasm')
      if (!strings || !wasm) unsupported('per-context code generation controls')
    }
    if (options.microtaskMode !== undefined && options.microtaskMode !== 'afterEvaluate') {
      throw Object.assign(new TypeError('Invalid options.microtaskMode'), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    validateImport(options.importModuleDynamically)
    return initialize(sandbox)
  }

  function initialize(sandbox, slots) {
    const id = ++sequence
    const suffix = id + '_' + Math.random().toString(36).slice(2)
    const ports = slots ? undefined : contextPorts(request, id, sandbox)
    contexts.set(sandbox, {
      id, ports, helper: '__vmContext' + suffix, binding: ports ? '__vmPort' + suffix : null,
      started: false, ready: false, closed: false, pending: Promise.resolve(),
      values: contextValues(sandbox, false, ports, slots),
    })
    return sandbox
  }

  function stateFor(sandbox) {
    const state = contexts.get(sandbox)
    if (!state) invalidArgumentType('contextifiedObject', 'an vm.Context', sandbox)
    return state
  }

  function checkOpen(state) {
    if (state.closed) throw Object.assign(new Error('The VM context is closed'), { code: 'ERR_VM_CONTEXT_CLOSED' })
  }

  function release(state) {
    if (state.closed) return
    state.closed = true
    state.handles?.clear()
    state.stale?.clear()
    state.ports?.dispose()
    registry?.unregister(state)
    if (state.started) return close(state.id)
  }

  async function execute(state, sandbox, script, timeout, command) {
    checkOpen(state)
    const { id, helper, values, ports, binding } = state
    const invoke = (source, limit) => {
      checkOpen(state)
      state.started = true
      return request('context', ['evaluate', id, source, limit, state.ready ? null : binding]).promise
    }
    const input = JSON.stringify(values.pack(command))
    const program = command ? helper + '.invoke(' + input + ')' : contextSource(script, helper)
    let output
    try {
      // 只有初次实际执行时才创建子会话。输入是纯数据，编解码器只持有子会话内建能力。
      const init = state.ready ? '' : '(' + prepareRealm.toString() + ')(this);\n' +
        'const ' + helper + ' = (' + contextValues.toString() + ')(this, true, undefined, ' + !ports +
        ', (' + compileBody.toString() + '));\n'
      const { statements, bindings } = command ? { statements: [] } : programs.get(script)
      const directive = statements.filter(node => node.directive !== undefined).at(-1)
      const initial = directive ? JSON.stringify(directive.expression.value) : ''
      // 归还已经离开父端作用域的函数编号，复用原有串行通道，不在终结回调里发消息。
      const stale = state.stale?.size ? Array.from(state.stale) : undefined
      const cleanup = stale ? helper + '.forget(' + JSON.stringify(stale) + ');' : ''
      const inspect = state.inspect && /\butil\b/.test(programs.get(script)?.code)
        ? helper + '.installUtil(' + state.inspect.toString() + ');' : ''
      const setup = init + (ports?.install(helper, binding) ?? '') + cleanup + inspect + helper + '.begin(' + initial + ');' +
        (command ? '' : helper + '.unpack(' + input + ',' + JSON.stringify(bindings) + ');') + ' ""'
      await invoke(setup, state.ready ? timeout : 0)
      checkOpen(state)
      if (stale) for (const value of stale) state.stale.delete(value)
      if (inspect) state.inspect = undefined
      if (!state.ready) registry?.register(sandbox, id, state)
      state.ready = true
      ports?.activate()
      output = await invoke(program, timeout)
      checkOpen(state)
    } catch (error) {
      if (state.closed) throw error
      if (!state.ready || error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || error.code === 'ERR_VM_CONTEXT_CLOSED') {
        await release(state)
      } else {
        // 未捕获错误发生前的赋值和删除也要交回。在引擎仍存活时单独取回状态。
        try {
          const snapshot = JSON.parse(await invoke(helper + '.recover()', timeout))
          const result = values.unpack(snapshot.graph)
          if (snapshot.thrown) return Promise.reject(snapshot.failure ? contextError(snapshot.failure) : result)
        } catch {
          // 不能让二次求值的异常替换用户脚本的原错误。
        }
      }
      throw nativeError(error)
    }
    const response = JSON.parse(output)
    const result = values.unpack(response.graph)
    if (response.thrown) throw response.failure ? contextError(response.failure) : result
    return result
  }

  function run(script, sandbox, options, command) {
    const state = stateFor(sandbox)
    runOptions(options)
    // 一次执行由多条有序消息构成，同一上下文的下一次执行必须等待写回完成。
    const work = state.pending.then(() => execute(state, sandbox, script, options?.timeout ?? 0, command))
    state.pending = work.then(() => {}, () => {})
    return work
  }

  function handleCleanup(state) {
    return new FinalizationRegistry(id => {
      if (state.closed || state.handles.get(id)?.deref()) return
      state.handles.delete(id)
      state.stale ??= new Set()
      state.stale.add(id)
    })
  }

  async function invoke(sandbox, command) {
    const state = stateFor(sandbox)
    const [id, result, length] = await run(undefined, sandbox, undefined, command)
    if (!id) return result
    const handles = state.handles ??= new Map()
    state.stale?.delete(id)
    const previous = handles.get(id)?.deref()
    if (previous) return previous
    // 句柄不能在父端解释函数源码。没有经静态转换的同步调用点直接拒绝。
    const handle = function () {
      unsupportedContextCall()
    }
    Object.defineProperties(handle, { name: { value: result }, length: { value: length } })
    const roots = command.extensions ?? [command.roots, command.receiver, command.args]
    alternateCall(handle, function () {
      'use strict'
      return invoke(sandbox, { id, args: Array.from(arguments), receiver: this, roots })
    })
    callables.add(handle)
    if (typeof WeakRef === 'function' && typeof FinalizationRegistry === 'function') {
      state.cleanup ??= handleCleanup(state)
      handles.set(id, new WeakRef(handle))
      state.cleanup.register(handle, id)
    } else handles.set(id, { deref: () => handle })
    return handle
  }

  function compileFunction(code, params, options = {}) {
    return compile(code, params, options, contexts)
  }
  alternateCall(compileFunction, (code, params, options = {}) => compile(code, params, options, contexts, invoke))

  async function fresh(script, sandbox, options) {
    const context = createContext(sandbox, contextOptions(options))
    try {
      return await run(script, context, options)
    } finally {
      if (sandbox === undefined) await release(stateFor(context))
    }
  }

  const runInContext = hostOperation('runInContext', (code, sandbox, options) => {
    stateFor(sandbox)
    if (typeof options === 'string') options = { filename: options }
    return run(new Script(code, options), sandbox, options)
  })
  const runInNewContext = hostOperation('runInNewContext', (code, sandbox, options) => {
    if (typeof options === 'string') options = { filename: options }
    return fresh(new Script(code, options), sandbox, options)
  })
  createReplContext = inspect => {
    const slots = new Map()
    const context = initialize(Object.create(null), slots)
    stateFor(context).inspect = inspect
    return {
      context, slots,
      evaluate(code, sandbox, filename) {
        const script = new Script(code, { filename })
        programs.get(script).repl = true
        return run(script, sandbox)
      },
      close: () => release(stateFor(context)),
    }
  }
  const methods = {
    runInContext: hostMethod('runInContext', function (sandbox, options) {
      return run(this, sandbox, options)
    }),
    runInNewContext: hostMethod('runInNewContext', function (sandbox, options) {
      return fresh(this, sandbox, options)
    }),
  }
  for (const [name, method] of Object.entries(methods)) {
    Object.defineProperty(method, 'length', { value: 2 })
    Object.defineProperty(Script.prototype, name, { value: method, writable: true, configurable: true })
  }
  for (const operation of [runInContext, runInNewContext]) Object.defineProperty(operation, 'length', { value: 3 })
  constructorNames({ isContext, createContext, compileFunction })
  return { ...vm, createContext, isContext, runInContext, runInNewContext, compileFunction }
}
