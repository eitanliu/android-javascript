import { parse } from 'acorn'

// 只处理显式使用异步存储的源码。保留原生 async 函数、作用域和微任务顺序，跳过无法逐次恢复的异步迭代。
export function prepareContexts(source, helper, module) {
  if (!/\b(?:async_hooks|AsyncLocalStorage)\b/.test(source)) return
  let name = helper
  if (!name) {
    name = '__asyncContext'
    while (source.includes(name)) name += '_'
  }
  const options = { ecmaVersion: 'latest', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, preserveParens: true }
  let program
  try {
    program = parse(source, { ...options, sourceType: module ? 'module' : 'script' })
  } catch {
    if (module) return
    program = parse(source, { ...options, sourceType: 'module' })
  }
  const frames = []
  const edits = []
  const readers = new Set()
  const callbacks = new Set()
  function visit(node, parent, frame, depth = 1) {
    if (!node?.type) return
    if (['FunctionExpression', 'FunctionDeclaration', 'ArrowFunctionExpression'].includes(node.type)) {
      const binding = node.id?.name ?? (parent.type === 'VariableDeclarator' ? parent.id.name : undefined)
      const handler = parent.type === 'CallExpression' && parent.arguments.includes(node) &&
        ['run', 'exit', 'then', 'catch', 'finally'].includes(parent.callee.property?.name)
      frame = { binding, handler, body: node.body, depth, points: [], recovery: [], calls: new Set() }
      if (node.async && !node.generator) frames.push(frame)
    }
    if (node.type === 'CallExpression') {
      const member = node.callee
      const key = member.computed ? member.property?.value : member.property?.name
      if (frame && key === 'getStore') {
        frame.reads = true
        if (frame.binding) readers.add(frame.binding)
      }
      if (frame && member.type === 'Identifier') frame.calls.add(member.name)
      if (key === 'run' || key === 'exit') {
        const fn = node.arguments[key === 'run' ? 1 : 0]
        if (fn?.type === 'Identifier') callbacks.add(fn.name)
      }
    }
    if (frame) {
      if (node.type === 'AwaitExpression') frame.points.push([node, depth])
      if (node.type === 'TryStatement') {
        if (node.handler?.param && node.handler.param.type !== 'Identifier') frame.blocked = true
        if (node.handler) frame.recovery.push(node.handler.body)
        if (node.finalizer) frame.recovery.push(node.finalizer)
      }
      if (node.type === 'ForOfStatement' && node.await || node.type === 'WithStatement' ||
          node.type === 'Identifier' && node.name === 'eval') frame.blocked = true
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) visit(item, node, frame, depth + 1)
      } else if (child?.type) visit(child, node, frame, depth + 1)
    }
  }
  visit(program)
  let slot = name + '_scope'
  while (source.includes(slot)) slot += '_'
  for (const frame of frames) {
    if (frame.blocked || !frame.points.length) continue
    if (!frame.reads && !frame.handler && !callbacks.has(frame.binding) &&
        ![...frame.calls].some(key => readers.has(key))) continue
    const { body, points, depth } = frame
    const block = body.type === 'BlockStatement'
    const start = block ? body.body.find(statement => !statement.directive).start : body.start
    const end = block ? body.end - 1 : body.end
    const open = (block ? ';' : '{') + 'const ' + slot + '=' + name + '.context();try{' + (block ? '' : 'return ')
    const close = '\n}finally{' + slot + '.leave()}' + (block ? '' : '}')
    edits.push([start, start, open, depth], [end, end, close, -depth])
    for (const [point, rank] of points) {
      edits.push([point.start, point.start + 5, slot + '.resume(await ' + slot + '.pause(', rank])
      edits.push([point.end, point.end, '))', -rank])
    }
    // await 拒绝时会直接跳转到用户的 catch 或 finally，正常路径再次调用 resume 不改变帧。
    for (const item of frame.recovery) {
      edits.push([item.start + 1, item.start + 1, slot + '.resume();', depth])
    }
  }
  if (!edits.length) return
  const parts = []
  let cursor = 0
  for (const [start, end, text] of edits.sort((a, b) => a[0] - b[0] || a[3] - b[3])) {
    parts.push(source.slice(cursor, start), text)
    cursor = end
  }
  parts.push(source.slice(cursor))
  return { name, source: parts.join('') }
}
