import { parse } from 'acorn'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { hostMethod, hostOperation } from './host-sync'
import { contextValues, prepareRealm } from './vm-values'

// 仅 runInThisContext 使用当前全局环境。新上下文交给独立的系统 isolate。
const evaluate = globalThis.eval
const programs = new WeakMap()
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

function validate(options) {
  object(options, 'options')
  check(options.filename, 'string', 'filename')
  integer(options.lineOffset, 'lineOffset', -2147483648, 2147483647)
  integer(options.columnOffset, 'columnOffset', -2147483648, 2147483647)
  if (options.cachedData !== undefined && !ArrayBuffer.isView(options.cachedData)) {
    invalidArgumentType('options.cachedData', 'an instance of Buffer, TypedArray, or DataView', options.cachedData)
  }
  check(options.produceCachedData, 'boolean', 'produceCachedData')
  if (options.importModuleDynamically !== undefined) unsupported('vm dynamic import hooks')
  if (options.produceCachedData) unsupported('V8 code cache generation')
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

class Script {
  #source

  constructor(code, options = {}) {
    const source = '' + code
    if (typeof options === 'string') options = { filename: options }
    validate(options)
    const comments = []
    const tree = parse(source, { ecmaVersion: 'latest', sourceType: 'script', onComment: comments })
    this.sourceURL = undefined
    this.sourceMapURL = undefined
    for (const item of comments) {
      if (item.type !== 'Line') continue
      const match = /^[#@]\s+(sourceURL|sourceMappingURL)=\s*([^\s'"]+)\s*$/.exec(item.value)
      if (match) this[match[1] === 'sourceURL' ? 'sourceURL' : 'sourceMapURL'] = match[2]
    }
    this.#source = source + (this.sourceURL ? '' : sourceLabel(options.filename ?? 'evalmachine.<anonymous>'))
    programs.set(this, { code: this.#source, statements: tree.body })
    if (options.cachedData !== undefined) this.cachedDataRejected = true
  }

  runInThisContext(options) {
    runOptions(options)
    if (options?.timeout !== undefined) unsupported('per-script interruption')
    return evaluate(this.#source)
  }
}
constructorNames({ Script })

function compileFunction(code, params, options = {}) {
  if (typeof code !== 'string') invalidArgumentType('code', 'of type string', code)
  object(options, 'options')
  if (params === undefined) params = []
  if (!Array.isArray(params)) invalidArgumentType('params', 'an instance of Array', params)
  for (const [index, name] of params.entries()) {
    if (typeof name !== 'string') invalidArgumentType('params[' + index + ']', 'of type string', name)
    if (!/^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(name)) {
      throw new SyntaxError('Invalid function parameter name')
    }
  }
  validate(options)
  if (options.parsingContext !== undefined) invalidArgumentType('options.parsingContext', 'an instance of Context', options.parsingContext)
  const { contextExtensions = [] } = options
  if (!Array.isArray(contextExtensions)) invalidArgumentType('options.contextExtensions', 'an instance of Array', contextExtensions)
  for (const [index, entry] of contextExtensions.entries()) object(entry, 'options.contextExtensions[' + index + ']')
  const body = code + sourceLabel(options.filename)
  // Function 独立解析形参与函数体，先完成语法检查，编译时不能运行用户代码。
  let fn = new Function(...params, body)
  if (contextExtensions.length) {
    const scopes = contextExtensions.map((_, index) => 'with(this[' + index + ']) {').join('')
    const factory = new Function(scopes + 'return function(' + params.join(',') + '){\n' + body +
      '\n}' + '}'.repeat(contextExtensions.length))
    fn = factory.call(contextExtensions)
  }
  Object.defineProperty(fn, 'name', { value: '' })
  if (options.cachedData !== undefined) fn.cachedDataRejected = true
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
  compileFunction,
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

// 声明和空语句不覆盖前一条语句的完成值。分支、循环和 try 则有自己的初始 undefined。
// 不进入函数或类的内部，也不把顶层词法声明包进函数或 try 块。
function contextSource(script, helper) {
  const program = programs.get(script)
  if (!program) invalidArgumentType('this', 'an instance of vm.Script', script)
  const { code, statements } = program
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
  let cursor = 0
  for (const node of statements) {
    parts.push(code.slice(cursor, node.start))
    if (node.directive !== undefined) {
      parts.push(code.slice(node.start, node.end))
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
  parts.push(code.slice(cursor), '\n;', helper, '.finish()')
  // 系统求值入口会强制严格模式。普通脚本用子上下文自己的间接 eval，顶层词法声明仍留在持久脚本环境。
  const source = parts.join('')
  return strict || lexical ? source : helper + '.evaluate(' + JSON.stringify(source) + ')'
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
    if (options.importModuleDynamically !== undefined) unsupported('vm dynamic import hooks')
    if (options.microtaskMode !== undefined && options.microtaskMode !== 'afterEvaluate') {
      throw Object.assign(new TypeError('Invalid options.microtaskMode'), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    const id = ++sequence
    contexts.set(sandbox, {
      id, helper: '__vmContext' + id + '_' + Math.random().toString(36).slice(2),
      ready: false, closed: false, pending: Promise.resolve(),
      values: contextValues(sandbox, false),
    })
    return sandbox
  }

  function stateFor(sandbox) {
    const state = contexts.get(sandbox)
    if (!state) invalidArgumentType('contextifiedObject', 'an vm.Context', sandbox)
    return state
  }

  async function execute(state, sandbox, script, timeout) {
    if (state.closed) throw Object.assign(new Error('The VM context is closed'), { code: 'ERR_VM_CONTEXT_CLOSED' })
    const { id, helper, values } = state
    const invoke = (source, limit) => request('context', ['evaluate', id, source, limit]).promise
    const input = JSON.stringify(values.pack())
    const program = contextSource(script, helper)
    let output
    try {
      // 只有初次实际执行时才创建子会话。输入是纯数据，编解码器只持有子会话内建能力。
      const init = state.ready ? '' : '(' + prepareRealm.toString() + ')(this);\n' +
        'const ' + helper + ' = (' + contextValues.toString() + ')(this, true);\n'
      const directive = programs.get(script).statements.filter(node => node.directive !== undefined).at(-1)
      const initial = directive ? JSON.stringify(directive.expression.value) : ''
      await invoke(init + helper + '.begin(' + initial + ');' + helper + '.unpack(' + input + '); ""', state.ready ? timeout : 0)
      if (!state.ready) registry?.register(sandbox, id, state)
      state.ready = true
      output = await invoke(program, timeout)
    } catch (error) {
      if (!state.ready || error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || error.code === 'ERR_VM_CONTEXT_CLOSED') {
        state.closed = true
        registry?.unregister(state)
        await close(id)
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

  function run(script, sandbox, options) {
    const state = stateFor(sandbox)
    runOptions(options)
    // 一次执行由多条有序消息构成，同一上下文的下一次执行必须等待写回完成。
    const work = state.pending.then(() => execute(state, sandbox, script, options?.timeout ?? 0))
    state.pending = work.then(() => {}, () => {})
    return work
  }

  async function fresh(script, sandbox, options) {
    const context = createContext(sandbox, contextOptions(options))
    try {
      return await run(script, context, options)
    } finally {
      if (sandbox === undefined) {
        const state = stateFor(context)
        registry?.unregister(state)
        if (state.ready && !state.closed) await close(state.id)
      }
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
  constructorNames({ isContext, createContext })
  return { ...vm, createContext, isContext, runInContext, runInNewContext }
}
