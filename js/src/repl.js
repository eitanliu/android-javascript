import { parse } from 'acorn'
import { sessionBuiltin } from './bindings'
import { bindingNames } from './esm'
import { execute } from './execute'
import { createInspect, inspect } from 'node-inspect-extracted'
import { getColorDepth } from './non-terminal'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { clearOnEOF, readline } from './readline'
import { createReplContext } from './vm'
import { historyFile } from './repl-history'

const REPL_MODE_SLOPPY = Symbol('repl-sloppy')
const REPL_MODE_STRICT = Symbol('repl-strict')
const syntax = { ecmaVersion: 'latest', allowAwaitOutsideFunction: true }
let sequence = 0
const localContexts = new WeakMap()
let loader

export function installReplLoader(current) {
  loader = current
}

// useGlobal 明确使用本会话。把跨行声明保留在当前全局，静态文件操作复用脚本入口的等待转换。
function globalLine(code, callback, failure) {
  const plan = loader.prepare(code)
  let source = plan?.source ?? code
  const program = parse(source, syntax)
  const declarations = []
  for (const node of program.body) {
    if (node.type === 'VariableDeclaration') {
      for (const item of node.declarations) {
        for (const name of bindingNames(item.id)) declarations.push([name, node.kind])
      }
    } else if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
      declarations.push([node.id.name, 'let'])
    }
  }
  if (declarations.length) {
    const last = program.body.at(-1)
    const position = last.type === 'ExpressionStatement' ? last.start : source.length
    const publish = declarations.map(([name, kind]) => {
      const arg = name === 'v' ? 'next' : 'v'
      const fields = kind === 'const' ? 'value:' + name + ',writable:false'
        : 'get:()=>' + name + ',set(' + arg + '){' + name + '=' + arg + '}'
      return 'Object.defineProperty(globalThis,' + JSON.stringify(name) + ',{configurable:true,enumerable:true,' + fields + '});'
    }).join('')
    source = source.slice(0, position) + '\n;' + publish + 'void 0;\n' + source.slice(position)
  }
  if (plan || declarations.length || /\b(await|import)\b/.test(code)) {
    return execute(source, loader.execute, plan).then(value => callback(null, value), failure)
  }
  callback(null, globalThis.eval(code))
}

function unsupported(message) {
  throw Object.assign(new Error(message), { code: 'ERR_NOT_SUPPORTED' })
}

// 可继续输入的标记继承 SyntaxError 的公开方法，本身不创建额外的原生错误和栈。
function Recoverable(error) {
  this.err = error
}
Object.setPrototypeOf(Recoverable, SyntaxError)
Object.setPrototypeOf(Recoverable.prototype, SyntaxError.prototype)

function isValidSyntax(input) {
  try {
    parse(input, syntax)
    return true
  } catch {
    try {
      parse('_=' + input, syntax)
      return true
    } catch {
      return false
    }
  }
}

function writer(value) {
  return inspect(value, writer.options)
}
writer.options = { ...inspect.defaultOptions, showProxy: true, colors: false }

function shouldColorize(stream) {
  if (process.env.FORCE_COLOR !== undefined) return getColorDepth() > 2
  return stream?.isTTY && (typeof stream.getColorDepth !== 'function' || stream.getColorDepth() > 2)
}

function evaluate(code, context, filename, callback) {
  const local = localContexts.get(context)
  if (!local && (!this.useGlobal || context !== globalThis)) unsupported('Expected a REPL context')
  if (code === '\n') return callback()
  const text = code.trim()
  if (text.startsWith('{') && text.endsWith('}') && isValidSyntax('(' + text + ')')) code = '(' + code + ')'
  function failure(error) {
    if (error instanceof SyntaxError) {
      try {
        parse(code, syntax)
      } catch (failure) {
        if (failure.pos === code.length || /^Unterminated (?:comment|template)/.test(failure.message)) {
          return callback(new Recoverable(error))
        }
      }
    }
    return callback(error)
  }
  let value
  try {
    const prefix = this.replMode === REPL_MODE_STRICT ? '"use strict";\n' : ''
    if (!local) return globalLine(prefix + code, callback, failure)
    value = local.evaluate(prefix + code, context, filename)
  } catch (error) {
    return failure(error)
  }
  value.then(result => callback(null, result), failure)
}

// 补全只读取数据属性，不为枚举候选值执行用户 getter。
function complete(line, callback) {
  const command = /^\s*\.([\w]*)$/.exec(line)
  if (command) {
    const prefix = command[1]
    return callback(null, [Object.keys(this.commands).filter(name => name.startsWith(prefix)).sort(), prefix])
  }
  const token = /[\w$.]*$/.exec(line)[0]
  const path = token.split('.')
  const prefix = path.pop()
  let source = this.context
  for (const part of path) {
    if (source == null) break
    source = Object.getOwnPropertyDescriptor(Object(source), part)?.value
  }
  const names = new Set()
  const base = token.slice(0, token.length - prefix.length)
  while (source != null) {
    for (const name of Object.getOwnPropertyNames(source)) {
      if (/^[a-zA-Z_$][\w$]*$/.test(name) && name.startsWith(prefix)) names.add(base + name)
    }
    source = Object.getPrototypeOf(source)
  }
  callback(null, [[...names].sort(), token])
}

function commands(server) {
  server.defineCommand('break', {
    help: 'Sometimes you get stuck, this gets you out',
    action() {
      this.clearBufferedCommand()
      this.displayPrompt()
    },
  })
  server.defineCommand('clear', {
    help: server.useGlobal ? 'Alias for .break' : 'Break, and also clear the local context',
    action() {
      this.clearBufferedCommand()
      if (!this.useGlobal) {
        if (localContexts.has(this.context)) this.output.write('Clearing context...\n')
        this.resetContext()
      }
      this.displayPrompt()
    },
  })
  server.defineCommand('exit', {
    help: 'Exit the REPL',
    action() {
      this.close()
    },
  })
  server.defineCommand('help', {
    help: 'Print this help message',
    action() {
      const names = Object.keys(this.commands).sort()
      const width = Math.max(...names.map(key => key.length)) + 3
      for (const name of names) {
        const { help } = this.commands[name]
        this.output.write('.' + (help ? name.padEnd(width) + help : name) + '\n')
      }
      this.output.write('\nPress Ctrl+C to abort current expression, Ctrl+D to exit the REPL\n')
      this.displayPrompt()
    },
  })
}

class Server extends readline.Interface {
  #buffer = ''
  #closing = false
  #serialized
  #pending = []
  #busy = false
  #ended = false
  #historyFile
  #previousHistory

  constructor(prompt, stream, evaluator, useGlobal, ignoreUndefined, replMode) {
    const options = prompt && typeof prompt === 'object'
      ? { ...prompt }
      : { prompt, stream, eval: evaluator, useGlobal, ignoreUndefined, replMode }
    const source = options.stream || options.socket || process
    const input = options.input ?? source.stdin ?? source
    const output = options.output ?? source.stdout ?? source
    if (options.breakEvalOnSigint && options.eval) {
      throw Object.assign(new TypeError('Cannot specify both "breakEvalOnSigint" and "eval" for REPL'), {
        code: 'ERR_INVALID_REPL_EVAL_CONFIG',
      })
    }
    if (options.breakEvalOnSigint) unsupported('Signal interruption is unavailable in this session')
    if (options.eval !== undefined && typeof options.eval !== 'function') {
      invalidArgumentType('eval', 'of type function', options.eval)
    }
    // REPL 模块加载时已经启用会话的域，每个新实例默认创建独立的求值域。
    const domain = options.domain || sessionBuiltin('node:domain').create()
    // 终端模式只改变当前流的按键解析与回显，输入、输出和关闭仍由 readline 管理。
    super({
      input, output, prompt: options.prompt, terminal: options.terminal, [clearOnEOF]: true,
      historySize: options.historySize, completer: options.completer ?? complete,
    })
    this.useGlobal = !!options.useGlobal
    this.#serialized = !options.eval
    this.ignoreUndefined = !!options.ignoreUndefined
    this.useColors = !!(this.terminal && options.useColors === undefined ? shouldColorize(output) : options.useColors)
    this.allowBlockingCompletions = !!options.allowBlockingCompletions
    this.breakEvalOnSigint = false
    this.editorMode = false
    this.last = undefined
    this.lastError = undefined
    this.replMode = options.replMode || REPL_MODE_SLOPPY
    // 域绑定保留调用者的 this，独立上下文仍由原求值器管理。
    this.eval = domain.bind(options.eval ?? evaluate)
    this.writer = options.writer || repl.writer
    if (this.writer === writer) writer.options.colors = this.useColors
    this.commands = Object.create(null)
    for (const key of ['input', 'output']) {
      Object.defineProperty(this, key + 'Stream', {
        configurable: true,
        get: () => this[key],
        set: value => {
          this[key] = value
        },
      })
    }
    this.resetContext()
    commands(this)
    let interrupted = false
    if (this.terminal) {
      // Ctrl+C 是输入流里的按键，取消当前行或未完成的命令，不发送进程信号。
      this.on('SIGINT', () => {
        if (this.#closing) return
        const empty = !this.line && !this.#buffer
        this.clearLine()
        if (empty && interrupted) return this.close()
        if (empty) this.output.write('(To exit, press Ctrl+C again or Ctrl+D or type .exit)\n')
        interrupted = empty
        this.clearBufferedCommand()
        this.lines.level = []
        this.displayPrompt()
      })
    }
    this.on('line', line => {
      if (this.#closing) return
      interrupted = false
      if (!this.#serialized) return this.#accept(line)
      this.#pending.push(line)
      this.#drain()
    })
    this.once('close', () => this.emit('exit'))
    this.displayPrompt()
  }

  // 同一输入块中的多行会同步到达。下一行和点命令都要等前一行的状态与输出交付。
  #drain() {
    while (!this.#closing && !this.#busy && this.#pending.length) this.#accept(this.#pending.shift())
    if (this.#ended && !this.#busy) this.close()
  }

  #accept(line) {
    if (this.#closing) return
    const command = /^\.([^\d\s]\S*)\s*(.*)$/.exec(line.trim())
    if (command) {
      const item = this.commands[command[1]]
      if (item) return item.action.call(this, command[2])
      this.output.write('Invalid REPL keyword\n')
      this.displayPrompt()
      return
    }
    const input = this.#buffer + line + '\n'
    this.lines.push(line)
    const context = this.context
    this.#busy = this.#serialized
    const finish = (error, ...results) => {
      if (this.closed) return
      if (this.#serialized) {
        this.#busy = false
        queueMicrotask(() => this.#drain())
        if (this.#closing || context !== this.context) return
      }
      this.clearBufferedCommand()
      if (error instanceof Recoverable) {
        this.#buffer = input
      } else if (error) {
        if (!this.underscoreErrAssigned) this.lastError = error
        this.output.write('Uncaught ' + String(error) + '\n')
      } else if (results.length) {
        const value = results[0]
        if (!this.underscoreAssigned) this.last = value
        if (value !== undefined || !this.ignoreUndefined) this.output.write(this.writer(value) + '\n')
      }
      this.displayPrompt()
    }
    this.eval(input, this.context, 'REPL' + ++sequence, finish)
  }

  createContext() {
    if (this.useGlobal) return globalThis
    if (!this.#serialized) return Object.create(null)
    const local = createReplContext(createInspect)
    localContexts.set(local.context, local)
    return local.context
  }
  setupHistory(config = {}, callback) {
    const options = typeof config === 'string' ? { filePath: config } : config
    const ready = typeof callback === 'function' ? callback : options.onHistoryFileLoaded
    if (ready && typeof ready !== 'function') invalidArgumentType('onHistoryFileLoaded', 'of type function', ready)
    const previous = this.history
    this.setupHistoryManager({ ...options, size: options.size === undefined ? this.historySize : options.size })
    // 切换历史文件前完成旧记录的写入，不能把新数组刷入上一次的文件。
    if (this.#historyFile) this.#previousHistory = this.#historyFile.close(previous)
    this.#historyFile = undefined
    const file = typeof options.filePath === 'string' ? options.filePath.trim() : options.filePath
    if (!ready || file === '') {
      if (this.#previousHistory && this.paused && !this.closed) this.resume()
      if (ready) ready(null, this)
      return
    }
    this.#historyFile = historyFile(this, file, ready, this.#previousHistory)
    this.#historyFile.start()
  }
  resetContext() {
    localContexts.get(this.context)?.close()
    this.context = this.createContext()
    this.lines = []
    this.lines.level = []
    for (const [name, field, assigned] of [['_', 'last', 'underscoreAssigned'], ['_error', 'lastError', 'underscoreErrAssigned']]) {
      this[assigned] = false
      const slot = {
        configurable: true,
        get: () => this[field],
        set: value => {
          this[field] = value
          if (!this[assigned]) this.output.write('Expression assignment to ' + name + ' now disabled.\n')
          this[assigned] = true
        },
      }
      Object.defineProperty(this.context, name, slot)
      localContexts.get(this.context)?.slots.set(name, slot)
    }
    this.emit('reset', this.context)
  }
  clearBufferedCommand() {
    this.#buffer = ''
  }
  setPrompt(prompt) {
    this._initialPrompt = prompt
    super.setPrompt(prompt)
  }
  displayPrompt(preserveCursor) {
    super.setPrompt(this.#buffer ? '| ' : this._initialPrompt)
    this.prompt(preserveCursor)
  }
  complete(...args) {
    this.completer(...args)
  }
  completeOnEditorMode(callback) {
    return (error, result) => {
      if (error) return callback(error)
      const [values, token = ''] = result
      const names = values.filter(Boolean)
      if (!token || !names.length) return callback(null, [names, token])
      let shared = names[0]
      for (const name of names) while (!name.startsWith(shared)) shared = shared.slice(0, -1)
      callback(null, [[shared], token])
    }
  }
  defineCommand(keyword, command) {
    if (typeof command === 'function') command = { action: command }
    if (typeof command.action !== 'function') invalidArgumentType('cmd.action', 'of type function', command.action)
    this.commands[keyword] = command
  }
  close() {
    if (this.#closing || this.closed) return
    // 输入自然结束时先处理已收到的行；主动关闭则立即终止正在运行的子上下文。
    if (this.#serialized && this.input.readableEnded && this.#busy && !this.#ended) {
      this.#ended = true
      return
    }
    this.#closing = true
    this.#pending.length = 0
    const closing = [
      localContexts.get(this.context)?.close(), this.#historyFile?.close(), this.#previousHistory,
    ].filter(Boolean)
    if (closing.length) Promise.all(closing).then(() => super.close())
    else process.nextTick(() => super.close())
  }
}

const REPLServer = new Proxy(Server, {
  apply(Type, receiver, args) {
    return Reflect.construct(Type, args)
  },
})
Object.defineProperty(Server.prototype, 'constructor', { value: REPLServer })
for (const key of Object.getOwnPropertyNames(Server.prototype)) {
  if (key !== 'constructor') Object.defineProperty(Server.prototype, key, { enumerable: true })
}

function start(prompt, stream, evaluator, useGlobal, ignoreUndefined, replMode) {
  return new REPLServer(prompt, stream, evaluator, useGlobal, ignoreUndefined, replMode)
}

constructorNames({ REPLServer, Recoverable })
export const repl = { start, writer, REPLServer, REPL_MODE_SLOPPY, REPL_MODE_STRICT, Recoverable, isValidSyntax }
let names
for (const key of ['builtinModules', '_builtinLibs']) {
  Object.defineProperty(repl, key, {
    configurable: true,
    get: () => names ??= sessionBuiltin('node:module').builtinModules.filter(name => !name.startsWith('_') && !name.startsWith('node:')),
    set: value => {
      names = value
    },
  })
}
