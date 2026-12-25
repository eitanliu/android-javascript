import { parse } from 'acorn'
import { inspect } from 'node-inspect-extracted'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { readline } from './readline'

const REPL_MODE_SLOPPY = Symbol('repl-sloppy')
const REPL_MODE_STRICT = Symbol('repl-strict')
const syntax = { ecmaVersion: 'latest', allowAwaitOutsideFunction: true }
let sequence = 0

function unsupported(message) {
  throw Object.assign(new Error(message), { code: 'ERR_NOT_SUPPORTED' })
}

class Recoverable extends SyntaxError {
  constructor(error) {
    super()
    this.err = error
  }
}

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

function evaluate(code, context, filename, callback) {
  if (!this.useGlobal || context !== globalThis) unsupported('An isolated REPL requires a custom eval function')
  if (code === '\n') return callback()
  const text = code.trim()
  if (text.startsWith('{') && text.endsWith('}') && isValidSyntax('(' + text + ')')) code = '(' + code + ')'
  let value
  try {
    const prefix = this.replMode === REPL_MODE_STRICT ? '"use strict";\n' : ''
    value = globalThis.eval(prefix + code)
  } catch (error) {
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
  callback(null, value)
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
      if (!this.useGlobal) this.resetContext()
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
    if (options.terminal ?? output.isTTY) unsupported('Only non-terminal REPL streams are supported')
    if (options.breakEvalOnSigint) unsupported('Signal interruption is unavailable in this session')
    if (options.eval !== undefined && typeof options.eval !== 'function') {
      invalidArgumentType('eval', 'of type function', options.eval)
    }
    if (!options.useGlobal && !options.eval) unsupported('An isolated REPL requires a custom eval function')
    super({ input, output, prompt: options.prompt, terminal: false, completer: options.completer ?? complete })
    this.useGlobal = !!options.useGlobal
    this.ignoreUndefined = !!options.ignoreUndefined
    this.useColors = !!options.useColors
    this.allowBlockingCompletions = !!options.allowBlockingCompletions
    this.breakEvalOnSigint = false
    this.editorMode = false
    this.replMode = options.replMode || REPL_MODE_SLOPPY
    this.eval = options.eval ?? evaluate
    this.writer = options.writer ?? (this.useColors ? value => inspect(value, { ...writer.options, colors: true }) : writer)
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
    this.on('line', line => this.#accept(line))
    this.once('close', () => this.emit('exit'))
    this.displayPrompt()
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
    const finish = (error, ...results) => {
      if (this.closed) return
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
    // 自定义求值器自行解释传入的数据对象，内置求值器只在显式选择会话全局时运行。
    return this.useGlobal ? globalThis : Object.create(null)
  }
  setupHistory(options = {}) {
    if (typeof options === 'string' || options?.filePath != null) unsupported('File-backed REPL history is unavailable')
    this.setupHistoryManager(options)
  }
  resetContext() {
    this.context = this.createContext()
    this.lines = []
    this.lines.level = []
    for (const [name, field, assigned] of [['_', 'last', 'underscoreAssigned'], ['_error', 'lastError', 'underscoreErrAssigned']]) {
      this[assigned] = false
      Object.defineProperty(this.context, name, {
        configurable: true,
        get: () => this[field],
        set: value => {
          this[field] = value
          if (!this[assigned]) this.output.write('Expression assignment to ' + name + ' now disabled.\n')
          this[assigned] = true
        },
      })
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
    this.#closing = true
    process.nextTick(() => super.close())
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
    get: () => names ??= globalThis.require('node:module').builtinModules.filter(name => !name.startsWith('_') && !name.startsWith('node:')),
    set: value => {
      names = value
    },
  })
}
