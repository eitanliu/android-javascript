import util from '@jspm/core/nodelibs/util'

export class Console {
  #out
  #err
  #counters = new Map()
  #timers = new Map()
  #indent = 0

  constructor(output, error) {
    const stdout = output?.stdout ?? output
    const stderr = output?.stderr ?? error ?? stdout
    if (typeof stdout?.write !== 'function' || typeof stderr?.write !== 'function') {
      throw Object.assign(new TypeError('Console requires writable streams'), { code: 'ERR_CONSOLE_WRITABLE_STREAM' })
    }
    this.#out = stdout
    this.#err = stderr
    for (const name of Object.getOwnPropertyNames(Console.prototype)) {
      if (name !== 'constructor') this[name] = this[name].bind(this)
    }
  }

  #write(stream, values) {
    const pad = '  '.repeat(this.#indent)
    const line = util.format(...values).replaceAll('\n', '\n' + pad)
    stream.write(pad + line + '\n')
  }

  log(...values) {
    this.#write(this.#out, values)
  }

  info(...values) {
    this.log(...values)
  }

  debug(...values) {
    this.log(...values)
  }

  warn(...values) {
    this.#write(this.#err, values)
  }

  error(...values) {
    this.warn(...values)
  }

  dir(value, options) {
    this.log(util.inspect(value, options))
  }

  dirxml(...values) {
    this.log(...values)
  }

  trace(...values) {
    const trace = new Error(util.format(...values))
    trace.name = 'Trace'
    Error.captureStackTrace?.(trace, Console.prototype.trace)
    this.error(trace.stack ?? trace.toString())
  }

  clear() {
    if (this.#out.isTTY) this.#out.write('\x1b[1;1H\x1b[0J')
  }

  assert(condition, ...values) {
    if (!condition) this.error(values.length ? 'Assertion failed: ' + util.format(...values) : 'Assertion failed')
  }

  count(label = 'default') {
    const count = (this.#counters.get(label) ?? 0) + 1
    this.#counters.set(label, count)
    this.log(label + ': ' + count)
  }

  countReset(label = 'default') {
    this.#counters.delete(label)
  }

  time(label = 'default') {
    if (!this.#timers.has(label)) this.#timers.set(label, performance.now())
  }

  timeLog(label = 'default', ...values) {
    if (!this.#timers.has(label)) return
    this.log(label + ': ' + (performance.now() - this.#timers.get(label)) + 'ms', ...values)
  }

  timeEnd(label = 'default') {
    this.timeLog(label)
    this.#timers.delete(label)
  }

  group(...values) {
    if (values.length) this.log(...values)
    this.#indent++
  }

  groupCollapsed(...values) {
    this.group(...values)
  }

  groupEnd() {
    if (this.#indent) this.#indent--
  }

  table(rows, fields) {
    if (!rows || typeof rows !== 'object') return this.log(rows)
    const columns = fields ?? [...new Set(Object.values(rows).flatMap(row =>
      row && typeof row === 'object' ? Object.keys(row) : ['Values']))]
    this.log(['(index)', ...columns].join('\t'))
    for (const [index, row] of Object.entries(rows)) {
      const record = row && typeof row === 'object' ? row : { Values: row }
      this.log([index, ...columns.map(key => util.inspect(record[key]))].join('\t'))
    }
  }
}
