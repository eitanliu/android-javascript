import { Writable } from '@jspm/core/nodelibs/stream'
import stripAnsi from 'strip-ansi'
import EventEmitter from './events'
import { addAbortListener } from './event-target'
import { invalidArgumentType } from './platform-operations'
import { stringDecoder } from './string-decoder'
import { constructorNames } from './properties'

const escape = '\x1b'
const csi = escape + '['
const lineEnd = /\r\n|[\r\n\u2028\u2029]/
const promisify = Symbol.for('nodejs.util.promisify.custom')
const watermark = Symbol.for('nodejs.watermarkData')
export const clearOnEOF = Symbol()

function fail(Type, code, message) {
  const error = Object.assign(new Type(message), { code })
  error.toString = () => error.name + ' [' + code + ']: ' + message
  throw error
}

function integer(name, value, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number') invalidArgumentType(name, 'of type number', value)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. Received ' + value)
  }
}

function position(x, y) {
  return csi + (typeof y === 'number' ? (y + 1) + ';' + (x + 1) + 'H' : (x + 1) + 'G')
}

function movement(x, y) {
  let result = ''
  if (x) result += csi + Math.abs(x) + (x < 0 ? 'D' : 'C')
  if (y) result += csi + Math.abs(y) + (y < 0 ? 'A' : 'B')
  return result
}

function erase(direction) {
  return csi + (direction < 0 ? '1K' : direction > 0 ? '0K' : '2K')
}

function send(stream, text, callback) {
  if (callback !== undefined && typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
  if (stream != null && text) return stream.write(text, callback)
  if (callback) process.nextTick(callback, null)
  return true
}

function cursorTo(stream, x, y, callback) {
  if (typeof y === 'function') {
    callback = y
    y = undefined
  }
  if (Number.isNaN(x) || Number.isNaN(y)) {
    const name = Number.isNaN(x) ? 'x' : 'y'
    fail(TypeError, 'ERR_INVALID_ARG_VALUE', "The argument '" + name + "' is invalid. Received NaN")
  }
  if (typeof x !== 'number' && typeof y === 'number' && stream != null) {
    fail(TypeError, 'ERR_INVALID_CURSOR_POS', 'Cannot set cursor row without setting its column')
  }
  return send(stream, typeof x === 'number' ? position(x, y) : '', callback)
}

function moveCursor(stream, dx, dy, callback) {
  return send(stream, movement(dx, dy), callback)
}

function clearLine(stream, direction, callback) {
  return send(stream, erase(direction), callback)
}

function clearScreenDown(stream, callback) {
  return send(stream, csi + '0J', callback)
}

// Promise 版先组装终端控制序列，提交时一次写入，回滚不能影响已发出的数据。
class Readline {
  #stream
  #pending = ''
  #auto
  constructor(stream, options = {}) {
    if (!(stream instanceof Writable) && !stream?._writableState) invalidArgumentType('stream', 'an instance of Writable', stream)
    const auto = options?.autoCommit
    if (auto != null && typeof auto !== 'boolean') invalidArgumentType('options.autoCommit', 'of type boolean', auto)
    this.#stream = stream
    this.#auto = auto
  }
  #queue(text) {
    if (this.#auto) process.nextTick(() => this.#stream.write(text))
    else this.#pending += text
    return this
  }
  clearLine(direction) {
    integer('dir', direction, -1, 1)
    return this.#queue(erase(direction))
  }
  clearScreenDown() {
    return this.#queue(csi + '0J')
  }
  cursorTo(x, y = undefined) {
    integer('x', x)
    if (y != null) integer('y', y)
    return this.#queue(position(x, y))
  }
  moveCursor(dx, dy) {
    if (!dx && !dy) return this
    integer('dx', dx)
    integer('dy', dy)
    return this.#queue(movement(dx, dy))
  }
  commit() {
    return new Promise(resolve => {
      this.#stream.write(this.#pending, resolve)
      this.#pending = ''
    })
  }
  rollback() {
    this.#pending = ''
    return this
  }
}

const controls = { '\r': 'return', '\n': 'enter', '\t': 'tab', '\b': 'backspace', '\x7f': 'backspace', ' ': 'space' }
const letters = {
  A: 'up', B: 'down', C: 'right', D: 'left', E: 'clear', F: 'end', H: 'home',
  P: 'f1', Q: 'f2', R: 'f3', S: 'f4', Z: 'tab',
}
const numbered = {
  1: 'home', 2: 'insert', 3: 'delete', 4: 'end', 5: 'pageup', 6: 'pagedown', 7: 'home', 8: 'end',
  200: 'paste-start', 201: 'paste-end',
}
for (const [index, n] of [11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 23, 24].entries()) numbered[n] = 'f' + (index + 1)

function parseKey(sequence) {
  const key = { sequence, name: undefined, ctrl: false, meta: false, shift: false }
  const value = sequence.replace(/^\x1b+/, '')
  if (!value) {
    key.name = 'escape'
    key.meta = true
  } else if (sequence !== value && value.length > 1 && /^[O[]/.test(value)) {
    const [, prefix, digits, mod, suffix] = /^(\[\[?|\x4f)(\d*)(?:;(\d+))?(.)$/.exec(value) ?? []
    const numeric = ['~', '^', '$'].includes(suffix) || suffix === 'm' && digits
    const bits = (Number(mod || (!numeric && digits)) || 1) - 1
    const lower = /^[a-e]$/.test(suffix)
    key.ctrl = !!(bits & 4) || suffix === '^' || lower && prefix === 'O'
    key.shift = !!(bits & 1) || suffix === '$' || suffix === 'Z' || lower && prefix === '['
    key.meta = !!(bits & 10)
    key.code = prefix ? prefix + (numeric ? digits : '') + suffix : value
    if (numeric) key.name = numbered[digits]
    else if (prefix === '[[' && /^[A-E]$/.test(suffix)) key.name = 'f' + (suffix.charCodeAt(0) - 64)
    else key.name = letters[suffix?.toUpperCase()]
    key.name ??= 'undefined'
  } else {
    key.meta = sequence !== value
    if (controls[value]) key.name = controls[value]
    else if (value.charCodeAt(0) <= 26) {
      key.ctrl = true
      key.name = String.fromCharCode(value.charCodeAt(0) + 96)
    } else if (/^[a-zA-Z0-9]$/.test(value)) {
      key.name = value.toLowerCase()
      key.shift = value !== key.name
    }
  }
  return key
}

// 解码器归输入流所有，重新建立 Interface 后可以继续解完上一个块的 UTF-8 字符。
const listening = new WeakSet()
function emitKeypressEvents(stream, options = {}) {
  if (listening.has(stream)) return
  listening.add(stream)
  const decoder = new stringDecoder.StringDecoder('utf8')
  const delay = options.escapeCodeTimeout ?? 500
  let pending = ''
  let timer
  function emit() {
    const key = parseKey(pending)
    pending = ''
    stream.emit('keypress', key.sequence.startsWith(escape) ? undefined : key.sequence, key)
  }
  function onData(chunk) {
    if (!stream.listenerCount('keypress')) {
      stream.removeListener('data', onData)
      stream.on('newListener', attach)
      return
    }
    const text = decoder.write(chunk)
    if (!text) return
    clearTimeout(timer)
    for (const char of text) {
      pending += char
      if (/^\x1b{1,2}(?:(?:\[\[?|O)[\d;]*)?$/.test(pending)) continue
      emit()
    }
    if (pending.endsWith(escape)) timer = setTimeout(emit, delay)
  }
  function attach(type) {
    if (type !== 'keypress') return
    stream.removeListener('newListener', attach)
    stream.on('data', onData)
  }
  if (stream.listenerCount('keypress')) attach('keypress')
  else stream.on('newListener', attach)
}

// 同一接口的迭代器共用一个消费位置。在一块输入中已拆出的行全部交付后才恢复读取下一块。
function lineIterator(reader) {
  const lines = []
  const waiting = []
  let offset = 0
  let ended = !!reader.closed
  let paused = false
  let failure
  const state = {
    get size() { return lines.length - offset },
    get low() { return 1 },
    get high() { return 1024 },
    get isPaused() { return paused },
  }
  function receive(value) {
    if (waiting.length) waiting.shift().resolve({ value, done: false })
    else lines.push(value)
    if (!paused && state.size > state.high) {
      paused = true
      reader.pause()
    }
  }
  function finish() {
    ended = true
    reader.off('line', receive)
    reader.off('error', failRead)
    reader.off('close', finish)
    for (const call of waiting.splice(0)) call.resolve({ value: undefined, done: true })
  }
  function failRead(error) {
    if (waiting.length) waiting.shift().reject(error)
    else failure = error
    finish()
  }
  if (!ended) reader.on('line', receive).on('error', failRead).on('close', finish)
  return {
    [watermark]: state,
    [Symbol.asyncIterator]() { return this },
    async next() {
      if (state.size) {
        const value = lines[offset]
        lines[offset++] = undefined
        if (offset === lines.length) {
          lines.length = 0
          offset = 0
        }
        if (paused && state.size < state.low) {
          paused = false
          // 恢复流的下一个读取任务须排在本次 next 的消费方之后，避免新块抢先填满队列。
          queueMicrotask(() => {
            if (!reader.closed && !paused) reader.resume()
          })
        }
        return { value, done: false }
      }
      if (failure) {
        const error = failure
        failure = undefined
        throw error
      }
      if (ended) return { value: undefined, done: true }
      const task = Promise.withResolvers()
      waiting.push(task)
      return task.promise
    },
    async return() {
      finish()
      return { value: undefined, done: true }
    },
    throw(error) {
      if (!(error instanceof Error)) invalidArgumentType('EventEmitter.AsyncIterator', 'an instance of Error', error)
      failRead(error)
    },
  }
}

function abortError(signal) {
  return Object.assign(new Error('The operation was aborted', { cause: signal.reason }), { name: 'AbortError', code: 'ABORT_ERR' })
}

function validateSignal(signal) {
  if (signal != null && typeof signal.aborted !== 'boolean') invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
}

function word(text) {
  return /^(?:\s+|\w+|[^\w\s]+)\s*/.exec(text)?.[0].length ?? 0
}

function display(text, columns, tabSize) {
  let cols = 0
  let rows = 0
  for (const char of stripAnsi(text)) {
    if (char === '\n') {
      cols = 0
      rows++
      continue
    }
    if (/[\p{Mark}\p{Cf}]/u.test(char)) continue
    const wide = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Emoji_Presentation}\uff01-\uff60]/u.test(char)
    if (wide && cols + 1 === columns) cols++
    cols += char === '\t' ? tabSize - cols % tabSize : wide ? 2 : 1
    if (cols >= columns) {
      rows += Math.floor(cols / columns)
      cols %= columns
    }
  }
  return { cols, rows }
}

// 两种公开接口共用输入参数和历史记录初始化，流监听在设置提示符之后才生效。
class InterfaceConstructor extends EventEmitter {
  constructor(input, output, completer, terminal, options) {
    super()
    if (completer !== undefined && typeof completer !== 'function') {
      fail(TypeError, 'ERR_INVALID_ARG_VALUE', "The argument 'completer' is invalid. Received " + String(completer))
    }
    this.tabSize = options.tabSize === undefined ? 8 : options.tabSize
    integer('tabSize', this.tabSize, 1, 0xffffffff)
    this.escapeCodeTimeout = options.escapeCodeTimeout === undefined ? 500 : options.escapeCodeTimeout
    if (!Number.isFinite(this.escapeCodeTimeout)) {
      fail(TypeError, 'ERR_INVALID_ARG_VALUE', "The property 'input.escapeCodeTimeout' is invalid. Received 500")
    }
    this.setupHistoryManager({
      history: options.history, size: options.historySize,
      removeHistoryDuplicates: options.removeHistoryDuplicates,
    })
    this.input = input
    this.output = output
    this.terminal = !!(terminal === undefined ? output?.isTTY : terminal)
    this.completer = completer
    this.isCompletionEnabled = true
    this.crlfDelay = Math.max(options.crlfDelay || 100, 100)
    this.line = ''
  }
}

class LineReader extends InterfaceConstructor {
  #prompt
  #clearOnEOF
  #iterator
  #pending
  #lastCR
  #lastTab = false
  #historyPrefix
  #historyColumn
  #multiline = false
  #buffer = ''
  #decoder = new stringDecoder.StringDecoder('utf8')

  constructor(input, output, completer, terminal) {
    const options = input?.input ? input : {}
    if (options.input) ({ input, output, terminal, completer } = options)
    super(input, output, completer, terminal, options)
    this.#clearOnEOF = options[clearOnEOF]
    this.setPrompt(options.prompt === undefined ? '> ' : options.prompt)
    const signal = options.signal
    validateSignal(signal)
    const onError = error => this.emit('error', error)
    const onEnd = () => {
      const tail = this.terminal ? this.line : this.#buffer
      if (tail) this.emit('line', tail)
      this.close()
    }
    const event = this.terminal ? 'keypress' : 'data'
    const onInput = this.terminal ? (data, key) => this.#edit(data, key) : chunk => this.#read(chunk)
    const resize = () => this.#refresh()
    const abort = () => this.close()
    input.on('error', onError)
    if (this.terminal) {
      this.cursor = 0
      emitKeypressEvents(input, this)
      input.setRawMode?.(true)
      output?.on?.('resize', resize)
    }
    input.on(event, onInput)
    input.on('end', onEnd)
    this.once('close', () => {
      input.removeListener(event, onInput)
      input.removeListener('end', onEnd)
      input.removeListener('error', onError)
      output?.removeListener?.('resize', resize)
      this.#pending?.cleanup()
    })
    if (signal?.aborted) process.nextTick(abort)
    else if (signal) {
      const registration = addAbortListener(signal, abort)
      this.once('close', registration[Symbol.dispose])
    }
    input.resume()
  }

  setupHistoryManager({ history = [], size = 30, removeHistoryDuplicates = false }) {
    if (!Array.isArray(history)) invalidArgumentType('history', 'an instance of Array', history)
    if (typeof size !== 'number') invalidArgumentType('size', 'of type number', size)
    if (size < 0 || Number.isNaN(size)) fail(RangeError, 'ERR_OUT_OF_RANGE', 'Invalid history size')
    this.history = history
    this.historySize = size
    this.historyIndex = -1
    this.removeHistoryDuplicates = removeHistoryDuplicates
    this.isFlushing = false
  }

  get columns() { return this.output?.columns || Infinity }
  setPrompt(prompt) { this.#prompt = prompt }
  getPrompt() { return this.#prompt }
  getCursorPos() {
    return display(this.#prompt + this.line.slice(0, this.cursor), this.columns, this.tabSize)
  }
  prompt(preserveCursor) {
    if (this.paused) this.resume()
    if (!this.terminal || process.env.TERM === 'dumb') this.output?.write(this.#prompt)
    else {
      if (!preserveCursor) this.cursor = 0
      this.#refresh()
    }
  }
  #refresh() {
    if (!this.output) return
    cursorTo(this.output, 0)
    clearScreenDown(this.output)
    this.output.write(this.#prompt + this.line)
    cursorTo(this.output, this.getCursorPos().cols)
  }
  #check() {
    if (this.closed) fail(Error, 'ERR_USE_AFTER_CLOSE', 'readline was closed')
  }
  pause() {
    this.#check()
    if (this.paused) return
    this.input.pause()
    this.paused = true
    this.emit('pause')
    return this
  }
  resume() {
    this.#check()
    if (!this.paused) return
    this.input.resume()
    this.paused = false
    this.emit('resume')
    return this
  }
  close() {
    if (this.closed) return
    this.pause()
    if (this.terminal) this.input.setRawMode?.(false)
    this.closed = true
    this.emit('close')
  }
  write(data, key) {
    this.#check()
    if (this.paused) this.resume()
    if (this.terminal) this.#edit(data, key)
    else this.#read(data)
  }
  clearLine() {
    if (this.terminal && this.cursor < this.line.length) {
      const from = this.getCursorPos()
      this.cursor = this.line.length
      const to = this.getCursorPos()
      if (from.rows === to.rows) moveCursor(this.output, to.cols - from.cols, 0)
      else this.#refresh()
    }
    this.output?.write('\r\n')
    this.line = ''
    this.cursor = 0
    this.#multiline = false
    this.#historyPrefix = undefined
    this.#historyColumn = undefined
  }
  [Symbol.asyncIterator]() {
    return this.#iterator ??= lineIterator(this)
  }
  _ask(query, signal, resolve, reject) {
    validateSignal(signal)
    if (signal?.aborted) {
      reject?.(abortError(signal))
      return
    }
    this.#check()
    if (this.#pending) return this.prompt()
    const prompt = this.#prompt
    const cancel = () => {
      this.#pending = undefined
      this.setPrompt(prompt)
      this.clearLine()
      reject?.(abortError(signal))
    }
    const registration = signal && addAbortListener(signal, cancel)
    const cleanup = () => registration?.[Symbol.dispose]()
    this.#pending = { prompt, resolve, reject, cleanup }
    this.setPrompt(query)
    this.prompt()
  }
  #line(value) {
    const pending = this.#pending
    if (!pending) return this.emit('line', value)
    this.#pending = undefined
    pending.cleanup()
    this.setPrompt(pending.prompt)
    const answer = pending.resolve
    answer(value)
  }
  #read(chunk) {
    if (chunk === undefined) return
    let text = this.#decoder.write(chunk)
    if (text.startsWith('\n') && Date.now() - this.#lastCR <= this.crlfDelay) text = text.slice(1)
    this.#lastCR = text.endsWith('\r') ? Date.now() : undefined
    const parts = text.split(lineEnd)
    parts[0] = this.#buffer + parts[0]
    this.#buffer = parts.pop()
    for (const value of parts) this.#line(value)
  }
  #accept() {
    let line = this.line
    if (line.trim() && this.historySize) {
      // 一条多行记录在历史中占一行，按新行在前的顺序存放。去重与截断均针对存储后的值。
      const entry = line.split('\n').reverse().join('\r')
      if (this.history[0] !== entry) {
        const old = this.removeHistoryDuplicates ? this.history.indexOf(entry) : -1
        if (old >= 0) this.history.splice(old, 1)
        this.history.unshift(entry)
        if (this.history.length > this.historySize) this.history.pop()
      }
      // history 监听器可以删掉刚加的记录，当前提交的值必须在通知前确定。
      line = this.#multiline ? entry.split('\r').reverse().join('\r') : entry
      this.historyIndex = -1
      this.emit('history', this.history)
    }
    this.clearLine()
    this.#line(line)
  }
  #navigate(delta, arrows) {
    if (arrows && this.#multiline) {
      const lines = this.line.split('\n')
      const row = this.line.slice(0, this.cursor).split('\n').length - 1
      const target = row - delta
      if (target >= 0 && target < lines.length) {
        const start = index => lines.slice(0, index).reduce((length, line) => length + line.length + 1, 0)
        this.#historyColumn ??= this.cursor - start(row)
        this.cursor = start(target) + Math.min(this.#historyColumn, lines[target].length)
        this.#refresh()
        return
      }
    }
    this.#historyColumn = undefined
    if (!this.history.length || this.historyIndex === (delta > 0 ? this.history.length : -1)) return
    const prefix = this.#historyPrefix ?? ''
    let index = this.historyIndex + delta
    while (index >= 0 && index < this.history.length &&
        (!this.history[index].startsWith(prefix) || this.history[index] === this.line)) index += delta
    this.historyIndex = index
    this.line = this.history[index]?.split('\r').reverse().join('\n') ?? prefix
    this.#multiline = this.line.includes('\n')
    this.cursor = this.line.length
    this.#refresh()
  }
  #complete(repeat) {
    const before = this.line.slice(0, this.cursor)
    const send = (error, result) => {
      if (error) return this.emit('error', error)
      const [choices, prefix] = result
      if (!choices.length) return
      let common = choices[0]
      for (const choice of choices) while (!choice.startsWith(common)) common = common.slice(0, -1)
      if (common.length > prefix.length) this.#insert(common.slice(prefix.length))
      else if (repeat) {
        this.output?.write('\r\n' + choices.join('\r\n') + '\r\n')
        this.#refresh()
      }
    }
    if (this.completer.length >= 2) this.completer(before, send)
    else {
      const result = this.completer(before)
      if (result?.then) result.then(value => send(null, value), send)
      else send(null, result)
    }
  }
  #insert(text) {
    if (!text) return
    const tail = this.line.slice(this.cursor)
    this.line = this.line.slice(0, this.cursor) + text + tail
    this.cursor += text.length
    if (tail) this.#refresh()
    else this.output?.write(text)
  }
  #edit(data, key = {}) {
    const name = key.name
    const repeat = this.#lastTab
    this.#lastTab = name === 'tab'
    const left = this.line.slice(0, this.cursor)
    const right = this.line.slice(this.cursor)
    const arrows = name === 'up' || name === 'down'
    if (arrows && !key.ctrl && !key.meta && !key.shift) {
      if (!this.#multiline) this.#historyPrefix ??= left
    } else {
      this.#historyColumn = undefined
      this.#historyPrefix = undefined
      if (this.historyIndex === this.history.length) this.historyIndex = -1
    }
    const back = () => /(?:\w+|[^\w\s]+)\s*$/.exec(left)?.[0].length ?? left.length
    const small = left.length ? left.codePointAt(left.length - 2) > 0xffff ? 2 : 1 : 0
    const next = String.fromCodePoint(right.codePointAt(0) ?? 0).length
    const move = target => {
      const pos = Math.max(0, Math.min(target, this.line.length))
      moveCursor(this.output, pos - this.cursor, 0)
      this.cursor = pos
    }
    const remove = (from, to) => {
      this.line = this.line.slice(0, from) + this.line.slice(to)
      this.cursor = from
      this.#refresh()
    }
    if (key.ctrl && (name === 'c' || name === 'd' && !this.line)) {
      if (name === 'c' && this.emit('SIGINT')) return
      if (name === 'd' && this.#clearOnEOF) this.clearLine()
      this.#pending?.reject?.(Object.assign(new Error('Aborted with Ctrl+' + name.toUpperCase()), {
        name: 'AbortError', code: 'ABORT_ERR',
      }))
      this.close()
    } else if (key.ctrl && name === 'u') remove(0, this.cursor)
    else if (key.ctrl && name === 'k') remove(this.cursor, this.line.length)
    else if ((key.meta || key.ctrl) && name === 'backspace' || key.ctrl && name === 'w') remove(this.cursor - back(), this.cursor)
    else if (key.meta && name === 'd' || (key.meta || key.ctrl) && name === 'delete') remove(this.cursor, this.cursor + word(right))
    else if (key.meta && name === 'b' || key.ctrl && name === 'left') move(this.cursor - back())
    else if (key.meta && name === 'f' || key.ctrl && name === 'right') move(this.cursor + word(right))
    else if (name === 'left' || key.ctrl && name === 'b') move(this.cursor - small)
    else if (name === 'right' || key.ctrl && name === 'f') move(this.cursor + next)
    else if (name === 'backspace' || key.ctrl && name === 'h') remove(this.cursor - small, this.cursor)
    else if (name === 'delete' || key.ctrl && name === 'd') remove(this.cursor, this.cursor + next)
    else if (name === 'home' || key.ctrl && name === 'a') move(0)
    else if (name === 'end' || key.ctrl && name === 'e') move(this.line.length)
    else if (arrows || key.ctrl && (name === 'p' || name === 'n')) {
      this.#navigate(name === 'up' || name === 'p' ? 1 : -1, arrows)
    } else if (name === 'tab' && this.completer && this.isCompletionEnabled) this.#complete(repeat)
    else if (name === 'return' || name === 'enter') {
      const now = Date.now()
      if (name === 'return' || !(now - this.#lastCR <= this.crlfDelay)) this.#accept()
      this.#lastCR = name === 'return' ? now : undefined
    } else if (!key.ctrl && !key.meta && data) {
      this.#lastCR = undefined
      const parts = String(data).split(lineEnd)
      this.#insert(parts[0])
      for (const value of parts.slice(1)) {
        this.#accept()
        this.#insert(value)
      }
    }
  }
}

LineReader.prototype[Symbol.dispose] = function () {
  this.close()
}

// 文件按行读取使用公共 readline 接口的基类，不暴露提问用的回调或 Promise 接口。
constructorNames({ Interface: LineReader, InterfaceConstructor })
export function fileLineReader(input) {
  return new LineReader({ input, crlfDelay: Infinity })
}

function Interface(input, output, completer, terminal) {
  return Reflect.construct(LineReader, [input, output, completer, terminal], new.target ?? Interface)
}
Object.setPrototypeOf(Interface, LineReader)
Object.setPrototypeOf(Interface.prototype, LineReader.prototype)
Interface.prototype.question = function question(query, options, callback) {
  if (typeof options === 'function') callback = options
  if (typeof callback === 'function') this._ask(query, options?.signal, callback)
}
Interface.prototype.question[promisify] = function question(query, options) {
  return new Promise((resolve, reject) => this._ask(query, options?.signal, resolve, reject))
}

const PromiseInterface = class Interface extends LineReader {
  question(query, options = {}) {
    return new Promise((resolve, reject) => this._ask(query, options?.signal, resolve, reject))
  }
}

export const readlinePromises = {
  Interface: PromiseInterface,
  Readline,
  createInterface(input, output, completer, terminal) {
    return new PromiseInterface(input, output, completer, terminal)
  },
}
export const readline = {
  Interface,
  clearLine,
  clearScreenDown,
  createInterface(input, output, completer, terminal) {
    return new Interface(input, output, completer, terminal)
  },
  cursorTo,
  emitKeypressEvents,
  moveCursor,
  promises: readlinePromises,
}
