import { Transform } from '@jspm/core/nodelibs/stream'
import { inspect } from 'node-inspect-extracted'
import path from 'path-browserify'

// 报告器只消费测试事件。非终端使用无颜色文本，覆盖率来自调用者提供的统计。
function display(value) {
  try {
    return inspect(value, { colors: false, breakLength: Infinity })
  } catch {
    return inspect(value, { colors: false, breakLength: Infinity, customInspect: false })
  }
}

function coverage(summary, prefix) {
  const tree = new Map()
  let width = 0
  let depth = 0
  let uncovered = 15
  for (const file of summary.files) {
    const parts = path.relative(summary.workingDirectory, file.path).split('/')
    depth = Math.max(depth, parts.length - 1)
    let current = tree
    for (const part of parts) {
      width = Math.max(width, part.length)
      if (!current.has(part)) current.set(part, new Map())
      current = current.get(part)
    }
    current.file = file
    const ranges = []
    for (const { line, count } of file.lines) {
      if (count !== 0) continue
      const last = ranges.at(-1)
      if (last && last.at(-1) + 1 === line) last[1] = line
      else ranges.push([line])
    }
    current.missed = ranges.map(range => range.join('-')).join(' ')
    uncovered = Math.max(uncovered, current.missed.length)
  }
  width = Math.max(9, width + depth)
  const rule = '-'.repeat(width + uncovered + 34)
  const lines = ['start of coverage report', rule, 'file'.padEnd(width) + ' | line % | branch % | funcs % | uncovered lines', rule]
  const row = (name, file, missed = '') => {
    const cells = [name.padEnd(width)]
    for (const [key, size] of [['coveredLinePercent', 6], ['coveredBranchPercent', 8], ['coveredFunctionPercent', 7]]) {
      cells.push((file ? file[key].toFixed(2) : '').padStart(size))
    }
    lines.push([...cells, missed].join(' | '))
  }
  function visit(folder, indent) {
    for (const [name, item] of folder) {
      row(indent + name, item.file, item.missed)
      if (item.size) visit(item, indent + ' ')
    }
  }
  visit(tree, '')
  lines.push(rule)
  row('all files', summary.totals)
  lines.push(rule, 'end of coverage report')
  return lines.map(line => prefix + line + '\n').join('')
}

function title(data, failed, details) {
  const { duration_ms: ms, passed_on_attempt: attempt, error } = data.details ?? {}
  let label = data.name
  let icon = failed ? '✖' : '✔'
  if (ms) label += ' (' + ms + 'ms)'
  if (attempt !== undefined) label += ' (passed on attempt ' + attempt + ')'
  if (data.skip !== undefined) {
    icon = '﹣'
    label += ' # ' + (typeof data.skip === 'string' && data.skip || 'SKIP')
  } else if (data.todo !== undefined) {
    if (failed) icon = '⚠'
    label += ' # ' + (typeof data.todo === 'string' && data.todo || 'TODO')
  } else if (data.expectFailure !== undefined) label += ' # EXPECTED FAILURE'
  if (details && error) {
    const value = error.code === 'ERR_TEST_FAILURE' ? error.cause : error
    label += '\n  ' + display(value).replace(/\r?\n/g, '\n  ') + '\n'
  }
  return icon + ' ' + label
}

async function* dot(source) {
  const failed = []
  const errors = []
  let summary
  let column = 0
  for await (const { type, data } of source) {
    if (type === 'test:pass' || type === 'test:fail') {
      if (type === 'test:fail') failed.push(data)
      yield type === 'test:pass' ? '.' : 'X'
      if (++column === Math.max(20, process.stdout.columns ?? 20)) {
        yield '\n'
        column = 0
      }
    } else if (type === 'test:diagnostic' && data.level === 'error') errors.push(data.message)
    else if (type === 'test:coverage') summary = data.summary
  }
  yield '\n'
  for (const message of errors) yield 'ℹ ' + message + '\n'
  if (errors.length && summary) yield coverage(summary, 'ℹ ')
  if (failed.length) yield '\nFailed tests:\n\n'
  for (const data of failed) yield title(data, true, true)
}

const escapes = { '\b': 'b', '\f': 'f', '\t': 't', '\r': 'r', '\n': 'n', '\v': 'v' }
function tapEscape(value) {
  return value.replace(/[\b\f\t\r\n\v]/g, c => '\\' + escapes[c]).replaceAll('\\', '\\\\').replaceAll('#', '\\#')
}

// TAP 诊断块保留错误原因、断言两端和调用栈。对象图重复引用必须终止展开。
function yaml(indent, key, value, seen = new Set()) {
  if (value === undefined) return ''
  const field = indent + '  ' + key + ':'
  if (value === null) return field + ' ~\n'
  if (seen.has(value)) return field + ' <Circular>\n'
  if (typeof value === 'string' && value.includes('\n')) {
    return field + ' |-\n' + value.split(/\r?\n/).map(line => indent + '    ' + line + '\n').join('')
  }
  if (typeof value !== 'object') return field + ' ' + display(value) + '\n'
  seen.add(value)
  if (value instanceof Date) return field + ' ' + value.toISOString() + '\n'
  let text = key == null ? '' : field + '\n'
  const nested = key == null ? indent : indent + '  '
  const error = value instanceof Error
  for (const [name, item] of Object.entries(value)) {
    if (error && (name === 'cause' || name === 'code')) continue
    text += yaml(nested, name, item, seen)
  }
  if (error) {
    const wrapped = value.code === 'ERR_TEST_FAILURE' &&
      ['testCodeFailure', 'hookFailed', 'uncaughtException', 'unhandledRejection'].includes(value.failureType)
    const cause = wrapped ? value.cause : null
    text += yaml(indent, 'error', cause?.message ?? value.message ?? '<unknown error>')
    const code = cause?.code ?? value.code
    const name = cause?.name ?? value.name
    if (code) text += yaml(indent, 'code', code)
    if (name && name !== 'Error') text += yaml(indent, 'name', name)
    const assertion = cause && typeof cause === 'object' && 'expected' in cause && 'actual' in cause ? cause : value
    if ('expected' in assertion && 'actual' in assertion) {
      text += yaml(indent, 'expected', assertion.expected, new Set(seen))
      text += yaml(indent, 'actual', assertion.actual, new Set(seen))
      if (assertion.operator) text += yaml(indent, 'operator', assertion.operator)
    }
    const stack = cause?.stack ?? value.stack
    const frames = typeof stack === 'string' ? stack.split(/\r?\n/).filter(line => /^    at ./.test(line)) : []
    if (frames.length) text += indent + '  stack: |-\n' + frames.map(line => indent + '    ' + line.slice(7) + '\n').join('')
  }
  return text
}

async function* tapReporter(source) {
  yield 'TAP version 13\n'
  for await (const { type, data } of source) {
    const pad = '    '.repeat(data.nesting ?? 0)
    if (type === 'test:start') yield pad + '# Subtest: ' + tapEscape(data.name) + '\n'
    else if (type === 'test:plan') yield pad + '1..' + data.count + '\n'
    else if (type === 'test:coverage') yield coverage(data.summary, pad + '# ')
    else if (type === 'test:log' || type === 'test:diagnostic') yield pad + '# ' + tapEscape(data.message) + '\n'
    else if (type === 'test:stderr' || type === 'test:stdout') {
      for (const line of data.message.split(/\r?\n/)) if (line) yield '# ' + tapEscape(line) + '\n'
    } else if (type === 'test:interrupted') {
      for (const test of data.tests) {
        const location = test.file ? ' at ' + test.file + ':' + test.line + ':' + test.column : ''
        yield '# ' + tapEscape('Interrupted while running: ' + test.name + location) + '\n'
      }
    } else if (type === 'test:pass' || type === 'test:fail') {
      const failed = type === 'test:fail'
      let text = pad + (failed ? 'not ok ' : 'ok ') + data.testNumber
      if (data.name) text += ' - ' + tapEscape(data.name)
      for (const [key, label] of [['skip', 'SKIP'], ['todo', 'TODO'], ['expectFailure', 'EXPECTED FAILURE']]) {
        if (data[key] === undefined) continue
        text += ' # ' + label
        if (typeof data[key] === 'string' && (data[key].length || key === 'expectFailure')) text += ' ' + tapEscape(data[key])
        break
      }
      yield text + '\n'
      let details = pad + '  ---\n'
      for (const key of ['duration_ms', 'type']) details += yaml(pad, key, data.details?.[key])
      if (failed && data.file) details += yaml(pad, 'location', data.file + ':' + data.line + ':' + data.column)
      yield details + yaml(pad, null, data.details?.error) + pad + '  ...\n'
    }
  }
}

function xml(value) {
  return String(value).replace(/&(?!(?:#\d{1,7};))/g, '&amp;').replaceAll('<', '&lt;')
}

function element(tag, attributes, depth, content = '') {
  const indent = '\t'.repeat(depth + 1)
  const fields = Object.entries(attributes).map(([key, value]) =>
    key + '="' + xml(value).replaceAll('\n', '&#10;').replaceAll('"', '&quot;') + '"')
  const head = indent + '<' + tag + ' ' + fields.join(' ')
  return head + (content ? '>\n' + content + indent + '</' + tag + '>\n' : '/>\n')
}

// JUnit 要先知道子用例数才能输出父标签。记录名称与嵌套层级，最后按原顺序输出各棵树。
async function* junitReporter(source) {
  yield '<?xml version="1.0" encoding="utf-8"?>\n'
  yield '<testsuites>\n'
  const roots = []
  const stack = []
  const children = () => stack.at(-1)?.children ?? roots
  function begin({ name, nesting }) {
    const item = { name, nesting, children: [] }
    children().push(item)
    stack.push(item)
  }
  function render(item) {
    if (item.comment != null) return '\t'.repeat(item.nesting + 1) + '<!-- ' + item.comment.replaceAll('--', '&#45;&#45;') + ' -->\n'
    const nested = item.children.map(render).join('')
    return element(item.tag, item.attrs ?? { name: item.name }, item.nesting, nested + (item.extra ?? ''))
  }
  for await (const { type, data } of source) {
    if (type === 'test:start') begin(data)
    else if (type === 'test:diagnostic' || type === 'test:log') {
      children().push({ nesting: data.nesting, comment: data.message })
    } else if (type === 'test:pass' || type === 'test:fail') {
      if (!stack.length) begin({ name: 'root', nesting: 0 })
      if (stack.at(-1).name !== data.name || stack.at(-1).nesting !== data.nesting) begin(data)
      const item = stack.pop()
      const tests = item.children.filter(child => child.comment == null)
      const duration = data.details.duration_ms
      const attrs = item.attrs = { name: data.name, time: (duration / 1000).toFixed(6) }
      if (tests.length) {
        item.tag = 'testsuite'
        attrs.disabled = 0
        attrs.errors = 0
        attrs.tests = tests.length
        attrs.failures = tests.filter(test => test.failed).length
        attrs.skipped = tests.filter(test => test.skipped).length
        item.failed = !!attrs.failures
        item.skipped = !!attrs.skipped
        attrs.timestamp = new Date(Date.now() - duration).toISOString()
        attrs.hostname = process.getBuiltinModule('os').hostname()
      } else {
        item.tag = 'testcase'
        attrs.classname = data.classname ?? 'test'
        if (data.file) attrs.file = data.file
        item.extra = ''
        for (const key of ['skip', 'todo']) {
          if (!data[key]) continue
          item.skipped = true
          item.extra += element('skipped', { type: key === 'skip' ? 'skipped' : 'todo', message: data[key] }, data.nesting + 1)
        }
        if (type === 'test:fail') {
          item.failed = true
          const error = data.details.error
          attrs.failure = error?.message ?? ''
          item.extra += element('failure', { type: error?.failureType || error?.code, message: attrs.failure.trim() },
            data.nesting + 1, xml(display(error)) + '\n')
        }
      }
    }
  }
  for (const root of roots) yield render(root)
  yield '</testsuites>\n'
}

class SpecReporter extends Transform {
  #parents = []
  #failed = []
  #cwd = process.cwd()

  constructor() {
    super({ writableObjectMode: true })
  }

  #failures() {
    if (!this.#failed.length) return ''
    const entries = ['\n✖ failing tests:\n']
    for (const item of this.#failed.splice(0)) {
      if (item.file) entries.push('test at ' + path.relative(this.#cwd, item.file) + ':' + item.line + ':' + item.column)
      entries.push(title(item, true, true))
    }
    return entries.join('\n')
  }

  _transform({ type, data }, encoding, done) {
    const indent = '  '.repeat(data.nesting ?? 0)
    let output = ''
    if (type === 'test:start') this.#parents.push(data)
    else if (type === 'test:stdout' || type === 'test:stderr') output = data.message
    else if (type === 'test:diagnostic' || type === 'test:log') output = indent + 'ℹ ' + data.message + '\n'
    else if (type === 'test:coverage') output = coverage(data.summary, indent + 'ℹ ')
    else if (type === 'test:summary' && data.file === undefined) output = this.#failures()
    else if (type === 'test:watch:restarted') output = '\nRestarted at ' + new Date().toLocaleString() + '\n'
    else if (type === 'test:interrupted' && data.tests.length) {
      output = '\nInterrupted while running:\n\n'
      for (const test of data.tests) {
        output += '  '.repeat(test.nesting) + '⚠ ' + test.name
        if (test.file) output += ' (' + path.relative(this.#cwd, test.file) + ':' + test.line + ':' + test.column + ')'
        output += '\n'
      }
    } else if (type === 'test:pass' || type === 'test:fail') {
      const failed = type === 'test:fail'
      if (failed && data.details?.error?.failureType !== 'subtestsFailed') this.#failed.push(data)
      const current = this.#parents.pop()
      if (current && (current.name !== data.name || current.nesting !== data.nesting)) {
        return done(Object.assign(new Error('Mismatched test events'), { code: 'ERR_ASSERTION' }))
      }
      for (const parent of this.#parents.splice(0)) output += '  '.repeat(parent.nesting) + '▶ ' + parent.name + '\n'
      output += indent + title(data, failed, false) + '\n'
    }
    done(null, output)
  }

  _flush(done) {
    done(null, this.#failures())
  }
}

class LcovReporter extends Transform {
  constructor(options) {
    super({ ...options, writableObjectMode: true })
  }

  _transform(event, encoding, done) {
    if (event.type !== 'test:coverage') return done()
    const lines = ['TN:']
    try {
      const { files, workingDirectory } = event.data.summary
      for (const file of files) {
        lines.push('SF:' + path.relative(workingDirectory, file.path))
        const names = file.functions.map((fn, index) => fn.name || 'anonymous_' + index)
        file.functions.forEach((fn, i) => lines.push('FN:' + fn.line + ',' + names[i]))
        file.functions.forEach((fn, i) => lines.push('FNDA:' + fn.count + ',' + names[i]))
        lines.push('FNF:' + file.totalFunctionCount, 'FNH:' + file.coveredFunctionCount)
        file.branches.forEach((branch, i) => lines.push('BRDA:' + [branch.line, i, 0, branch.count].join(',')))
        lines.push('BRF:' + file.totalBranchCount, 'BRH:' + file.coveredBranchCount)
        for (const entry of file.lines.toSorted((a, b) => a.line - b.line)) lines.push('DA:' + entry.line + ',' + entry.count)
        lines.push('LH:' + file.coveredLineCount, 'LF:' + file.totalLineCount, 'end_of_record')
      }
    } catch (error) {
      return done(error)
    }
    done(null, lines.join('\n') + '\n')
  }
}

function spec() { return new SpecReporter() }
function lcov() { return new LcovReporter(arguments[0]) }

// 保留命名导出及工厂函数形态，压缩后的函数名也要能与原生清单逐项对照。
for (const [name, value] of Object.entries({ dot, junitReporter, tapReporter, spec, lcov, SpecReporter, LcovReporter })) {
  Object.defineProperty(value, 'name', { value: name, configurable: true })
}
export const testReporters = Object.defineProperties({}, {
  dot: { get: () => dot, enumerable: true, configurable: true },
  junit: { get: () => junitReporter, enumerable: true, configurable: true },
  spec: { value: spec, enumerable: true, configurable: true },
  tap: { get: () => tapReporter, enumerable: true, configurable: true },
  lcov: { value: lcov, enumerable: true, configurable: true },
})
