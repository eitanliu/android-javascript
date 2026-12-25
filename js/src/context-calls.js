import { parse } from 'acorn'

// 沿用调用点转换后的源码，按函数边界处理显式读取异步存储的函数。
// 保留原参数、词法作用域与接收者。生成器、for await、super 等无法原样迁移的语义留给引擎。
export function prepareContexts(source, helper, module) {
  if (!/\b(?:async_hooks|AsyncLocalStorage)\b/.test(source)) return
  let name = helper
  if (!name) {
    name = '__asyncContext'
    while (source.includes(name)) name += '_'
  }
  const options = { ecmaVersion: 'latest', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }
  let program
  try {
    program = parse(source, { ...options, sourceType: module ? 'module' : 'script' })
  } catch {
    if (module) return
    program = parse(source, { ...options, sourceType: 'module' })
  }
  const frames = []
  const statements = new Set()
  function visit(node, frame, outer = []) {
    if (!node?.type) return
    if (['FunctionExpression', 'FunctionDeclaration', 'ArrowFunctionExpression'].includes(node.type)) {
      // 箭头函数沿用外层的 arguments、super 和 new.target，不能在其间插入普通函数。
      if (node.type !== 'ArrowFunctionExpression') outer = []
      else if (frame) outer = [...outer, frame]
      if (node.async && !node.generator && node.body.type === 'BlockStatement') {
        frame = { body: node.body, points: [] }
        frames.push(frame)
      } else frame = undefined
    }
    if (node.type === 'Super' || node.type === 'MetaProperty' ||
        node.type === 'Identifier' && ['arguments', 'eval'].includes(node.name)) {
      for (const parent of outer) parent.blocked = true
      if (frame) frame.blocked = true
    }
    if (frame) {
      if (node.type === 'BlockStatement' || node.type === 'SwitchCase') {
        for (const item of node.body ?? node.consequent) {
          if (item.type === 'ExpressionStatement') statements.add(item.start)
        }
      }
      if (node.type === 'AwaitExpression') frame.points.push(node)
      if (node.type === 'CallExpression' && node.callee.property?.name === 'getStore') frame.reads = true
      if (node.type === 'ForOfStatement' && node.await ||
          node.type === 'VariableDeclaration' && node.kind === 'var' ||
          node.type === 'Identifier' && node.name === 'yield') frame.blocked = true
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) visit(item, frame, outer)
      } else if (child?.type) visit(child, frame, outer)
    }
  }
  visit(program)
  const edits = []
  for (const frame of frames) {
    if (!frame.reads || frame.blocked || !frame.points.length) continue
    const { body, points } = frame
    const start = body.body.find(statement => !statement.directive).start
    edits.push([start, start, ';return ' + name + '.context((function*(){'])
    for (const point of points) {
      const prefix = statements.has(point.start) ? ';(yield (' : '(yield ('
      edits.push([point.start, point.start + 5, prefix], [point.end, point.end, '))'])
    }
    edits.push([body.end - 1, body.end - 1, '\n}).call(this))'])
  }
  if (!edits.length) return
  const parts = []
  let cursor = 0
  for (const [start, end, text] of edits.sort((a, b) => a[0] - b[0])) {
    parts.push(source.slice(cursor, start), text)
    cursor = end
  }
  parts.push(source.slice(cursor))
  return { name, source: parts.join('') }
}
