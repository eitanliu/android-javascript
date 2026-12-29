const databaseCalls = new Set([
  'open', 'exec', 'close', 'enableDefensive', 'serialize', 'deserialize', 'applyChangeset',
  'function', 'aggregate', 'setAuthorizer', 'dispose',
])
const statementCalls = new Set(['run', 'get', 'all', 'iterate', 'close', 'dispose'])
const sqliteObjects = new Set(['sqliteDb', 'sqliteStatement', 'sqliteTag', 'sqliteSession'])

// 只有本地函数的所有直接调用都传入同类对象时才传递来源。混合参数、展开参数和外部调用保留原语义。
export function sqliteParameters(calls, kind) {
  const sites = new Map()
  for (const { node } of calls) {
    if (node.type !== 'CallExpression') continue
    const frame = kind(node.callee)
    if (!frame?.callable || frame.exported) continue
    if (!sites.has(frame)) sites.set(frame, [])
    sites.get(frame).push(node.arguments)
  }
  let changed
  do {
    changed = false
    for (const [frame, entries] of sites) {
      for (const [index, param] of frame.node.params.entries()) {
        if (param.type !== 'Identifier') continue
        const binding = frame.scope.names.get(param.name)
        if (!binding?.parameter || binding.value) continue
        const type = kind(entries[0][index])
        if (sqliteObjects.has(type) && entries.every(args =>
          !args.slice(0, index + 1).some(arg => arg.type === 'SpreadElement') && kind(args[index]) === type)) {
          binding.value = type
          changed = true
        }
      }
    }
  } while (changed)
}

export function sqliteMember(kind, key) {
  if (kind === 'sqliteDb') {
    if (key === 'prepare') return 'sqlitePrepare'
    if (key === 'createSession') return 'sqliteSessionFactory'
    if (key === 'createTagStore') return 'sqliteTagFactory'
    if (databaseCalls.has(key)) return 'sqliteCall'
  }
  if ((kind === 'sqliteStatement' || kind === 'sqliteTag') && statementCalls.has(key)) return 'sqliteCall'
  if (kind === 'sqliteSession' && ['changeset', 'patchset', 'close', 'dispose'].includes(key)) return 'sqliteCall'
}

// 数据库封装类通常缓存语句，再把操作传给自身的串行队列。只跟踪同一类及其派生类中的连接字段。
export function sqliteReceivers() {
  const classes = new Map()
  const methods = new WeakMap()
  const receivers = new WeakMap()
  function method(frame) {
    while (frame?.node.type === 'ArrowFunctionExpression') frame = frame.enclosing
    return frame?.parent
  }
  return {
    imported: false,
    visit(node, parent, owner) {
      if (node.type === 'ClassBody') {
        classes.set(parent, { prepare: new Map(), exec: new Set(), fields: new Map() })
        for (const item of node.body) methods.set(item, parent)
      }
      if (node.type === 'ThisExpression') {
        const type = methods.get(method(owner))
        if (type) receivers.set(node, type)
      }
    },
    resolve(calls, kind, key, binding) {
      if (!classes.size) return
      for (const { node, owner } of calls) {
        if (node.type !== 'CallExpression') continue
        if (node.callee.type === 'Identifier' && node.arguments[0]?.value === 'node:sqlite') kind(node)
        if (node.callee.type !== 'MemberExpression') continue
        const target = node.callee.object
        if (target.type !== 'MemberExpression') continue
        const info = classes.get(receivers.get(target.object))
        if (!info) continue
        const field = key(target)
        if (typeof field !== 'string') continue
        if (key(node.callee) === 'prepare') info.prepare.set(field, method(owner))
        if (key(node.callee) === 'exec') info.exec.add(field)
      }
      if (!this.imported) return
      for (const [type, info] of classes) {
        const base = type.superClass
        if (base?.type === 'Identifier') info.base = classes.get(binding(base)?.value)
        for (const [field, definition] of info.prepare) {
          if (!info.exec.has(field)) continue
          info.fields.set(field, 'sqliteDb')
          if (definition?.kind === 'method') info.fields.set(key(definition), 'sqlitePrepare')
        }
      }
    },
    member(receiver, key) {
      const seen = new Set()
      for (let info = classes.get(receivers.get(receiver)); info && !seen.has(info); info = info.base) {
        seen.add(info)
        if (info.fields.has(key)) return info.fields.get(key)
      }
    },
    delegated({ node, parent }) {
      if (node.generator || parent?.type !== 'CallExpression' || !parent.arguments.includes(node)) return false
      let target = parent.callee
      while (target.type === 'MemberExpression') target = target.object
      return target.type === 'ThisExpression'
    },
  }
}
