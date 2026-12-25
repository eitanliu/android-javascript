import formatting from 'node-inspect-extracted'
import stripAnsi from 'strip-ansi'

// 颜色控制序列不占列。按 NFC 规范化后的码点计算宽度，组合表情的各个图形分开计数。
function width(text) {
  let columns = 0
  for (const char of stripAnsi(text).normalize('NFC')) {
    const code = char.codePointAt(0)
    if (code < 127) columns += code >= 32 ? 1 : 0
    else if (/\p{Emoji_Presentation}/u.test(char)) columns += 2
    else if (/\p{Mn}|\p{Me}|\p{Cf}|\p{Cc}/u.test(char)) continue
    else if (code >= 0x1f300 && code <= 0x1f64f) columns++
    else columns += formatting.getStringWidth(char, false)
  }
  return columns
}

function frame(names, columns) {
  const rows = [names]
  const widths = names.map(width)
  for (let index = 0; index < columns[0].length; index++) {
    const cells = columns.map((column, i) => {
      const text = Object.hasOwn(column, index) ? column[index] : ''
      widths[i] = Math.max(widths[i], width(text))
      return text
    })
    rows.push(cells)
  }
  const rules = widths.map(size => '─'.repeat(size + 2))
  const lines = ['┌' + rules.join('┬') + '┐']
  for (const row of rows) {
    const labels = row.map((text, i) => text + ' '.repeat(widths[i] - width(text)))
    lines.push('│ ' + labels.join(' │ ') + ' │')
    if (row === names) lines.push('├' + rules.join('┼') + '┤')
  }
  lines.push('└' + rules.join('┴') + '┘')
  return lines.join('\n')
}

export function renderTable(data, properties, style) {
  function cell(value) {
    const record = value !== null && typeof value === 'object' && !Array.isArray(value) &&
      !(ArrayBuffer.isView(value) && !(value instanceof DataView))
    const depth = record && Object.keys(value).length > 2 ? -1 : 0
    return formatting.inspect(value, { depth, maxArrayLength: 3, breakLength: Infinity, ...style() })
  }

  if (data instanceof Map || data instanceof Set) {
    const keys = []
    const values = []
    const keyed = data instanceof Map
    for (const entry of data) {
      if (keyed) keys.push(cell(entry[0]))
      values.push(cell(keyed ? entry[1] : entry))
    }
    const indexes = values.map((_, index) => cell(index))
    return keyed
      ? frame(['(iteration index)', 'Key', 'Values'], [indexes, keys, values])
      : frame(['(iteration index)', 'Values'], [indexes, values])
  }

  // 以无原型对象保存列，数字键沿用 JS 的排序规则，__proto__ 等字段仍是普通数据。
  const indexes = Object.keys(data)
  const fields = Object.create(null)
  const primitives = []
  for (const [index, name] of indexes.entries()) {
    const row = data[name]
    const primitive = row == null || typeof row !== 'object' && typeof row !== 'function'
    if (primitive && !properties) {
      primitives[index] = cell(row)
      continue
    }
    for (const key of properties ?? Object.keys(row)) {
      const column = fields[key] ??= []
      if (!primitive && Object.hasOwn(row, key)) column[index] = cell(row[key])
    }
  }
  const names = ['(index)', ...Object.keys(fields)]
  const columns = [indexes, ...Object.values(fields)]
  if (primitives.length) {
    names.push('Values')
    columns.push(primitives)
  }
  return frame(names, columns)
}
