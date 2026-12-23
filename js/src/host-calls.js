import { parse } from 'acorn'
import { fileNames } from './host-sync'
import { usageQueries } from './process-info'

const functions = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])
const processCalls = new Set(['chdir', 'loadEnvFile'])
const datagramCalls = new Set([
  'bindSync', 'connectSync', 'addMembership', 'dropMembership',
  'addSourceSpecificMembership', 'dropSourceSpecificMembership',
])
export const datagramPattern = /\b(?:bindSync|connectSync|(?:add|drop)(?:SourceSpecific)?Membership)\b/

function property(node) {
  const key = node.property ?? node.key
  if (!node.computed) return key?.name ?? key?.value
  if (key?.type === 'Literal') return key.value
  if (key?.type === 'MemberExpression' && key.object.name === 'Symbol' && key.property.name === 'dispose') return 'dispose'
}

function moduleName(name) {
  if (name === 'fs' || name === 'node:fs') return 'fs'
  if (name === 'fs/promises' || name === 'node:fs/promises') return 'promises'
  if (name === 'dgram' || name === 'node:dgram') return 'dgram'
  if (name === 'process' || name === 'node:process') return 'process'
}

function member(kind, key) {
  if (kind === 'global' && key === 'process') return 'process'
  if (kind === 'dgram' && (key === 'createSocket' || key === 'Socket')) return 'udpFactory'
  if (kind === 'udp' && datagramCalls.has(key)) return 'hostMethod'
  if (kind === 'process' && key === 'getBuiltinModule') return 'require'
  if (kind === 'process' && usageQueries.has(key)) return 'usage'
  if (kind === 'process' && key === 'report') return 'report'
  if (kind === 'report' && key === 'writeReport') return 'operation'
  if (kind === 'fs' && key === 'promises') return 'promises'
  if (kind === 'promises' && key === 'opendir') return 'openDir'
  if (kind === 'fs' && key === 'opendirSync') return 'openDirSync'
  if (kind === 'dir' && key === 'readSyncRecursive') return 'hostMethod'
  if (kind === 'process' && processCalls.has(key)) return 'operation'
  if (kind === 'fs' && key === 'mkdtempDisposableSync') return 'temporary'
  if (kind === 'fs' && key === 'Utf8Stream') return 'logClass'
  if (kind === 'log' && ['write', 'reopen', 'flushSync', 'end', 'destroy'].includes(key)) return 'operation'
  if (kind === 'fs' && fileNames.has(key)) return 'operation'
  if (kind === 'directory' && (key === 'remove' || key === 'dispose')) return 'operation'
  if (kind === 'operation' && key === 'native') return 'operation'
  if (['fs', 'process', 'dgram'].includes(kind) && key === 'default') return kind
}

// 只转换有静态来源的调用。单独收集作用域，避免同名参数、字符串和普通对象误触发。
export function prepareCalls(source, depends, module = false, memory = false) {
  if (!/Sync\b|Membership\b|\b(?:chdir|loadEnvFile|writeReport|Utf8Stream|readSyncRecursive|availableMemory|cpuUsage|threadCpuUsage|resourceUsage)\b|\brequire\s*\(/.test(source)) return
  let program
  try {
    program = parse(source, {
      ecmaVersion: 'latest', sourceType: module ? 'module' : 'script',
      allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true,
    })
  } catch (error) {
    if (!module && /\b(?:import|export)\b/.test(source)) return prepareCalls(source, depends, true, memory)
    throw error
  }
  const scopes = new WeakMap()
  const frames = new Map()
  const calls = []
  const identifiers = []
  const statements = new Set()
  const root = { node: program, callable: true, active: false, calls: [] }
  const globals = new Map([['process', 'process'], ['globalThis', 'global'], ['global', 'global'], ['require', 'require']])
  function bind(pattern, scope, value, fields = []) {
    if (!pattern) return
    if (pattern.type === 'Identifier') {
      scope.names.set(pattern.name, { value, fields })
    } else if (pattern.type === 'ObjectPattern') {
      for (const prop of pattern.properties) {
        if (prop.type === 'Property') bind(prop.value, scope, value, [...fields, property(prop)])
        else bind(prop.argument, scope)
      }
    } else if (pattern.type === 'AssignmentPattern') bind(pattern.left, scope, value, fields)
    else if (pattern.type === 'RestElement') bind(pattern.argument, scope)
    else if (pattern.type === 'ArrayPattern') for (const item of pattern.elements) bind(item, scope)
  }
  function walk(node, parent, scope, owner) {
    if (!node?.type) return
    if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') bind(node.id, scope, node)
    if (functions.has(node.type)) {
      const local = node.type === 'FunctionDeclaration' ||
        (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') ||
        (parent.type === 'CallExpression' && parent.callee === node)
      const frame = { node, callable: !node.generator && (node.async || local), active: false, calls: [] }
      frames.set(node, frame)
      scope = { parent: scope, names: new Map() }
      owner = frame
      if (node.id) bind(node.id, scope, node)
      for (const param of node.params) bind(param, scope)
    } else if (node.type === 'BlockStatement' || node.type === 'CatchClause' || node.type === 'ForStatement' ||
        node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
      scope = { parent: scope, names: new Map() }
      if (node.param) bind(node.param, scope)
    }
    scopes.set(node, scope)
    if (node.type === 'ExpressionStatement' && ['Program', 'BlockStatement', 'SwitchCase'].includes(parent.type)) {
      statements.add(node.start)
    }
    if (node.type === 'VariableDeclarator') bind(node.id, scope, node.init)
    if (node.type === 'ImportDeclaration') {
      const kind = moduleName(node.source.value)
      for (const item of node.specifiers) {
        const field = item.type === 'ImportSpecifier' ? [item.imported.name ?? item.imported.value] : []
        bind(item.local, scope, kind, field)
      }
    }
    if (node.type === 'CallExpression' || node.type === 'NewExpression') calls.push({ node, owner })
    if (node.type === 'Identifier') identifiers.push({ node, parent })
    for (const [key, child] of Object.entries(node)) {
      if (key === 'params' || key === 'id' || key === 'param' || key === 'specifiers' ||
          (key === 'property' && !node.computed) || (key === 'key' && !node.computed)) continue
      if (node.type === 'PropertyDefinition' || node.type === 'StaticBlock') continue
      if (Array.isArray(child)) {
        for (const item of child) walk(item, node, scope, owner)
      } else if (child?.type) walk(child, node, scope, owner)
    }
  }
  walk(program, null, { names: new Map() }, root)

  function kind(node, depth = 0) {
    if (!node || depth > 24) return
    if (typeof node === 'string') return node
    if (node.type === 'Identifier') {
      for (let scope = scopes.get(node); scope; scope = scope.parent) {
        if (!scope.names.has(node.name)) continue
        const { value, fields } = scope.names.get(node.name)
        return fields.reduce(member, kind(value, depth + 1))
      }
      return globals.get(node.name)
    }
    if (node.type === 'MemberExpression') return member(kind(node.object, depth + 1), property(node))
    if (node.type === 'ChainExpression' || node.type === 'AwaitExpression') return kind(node.expression ?? node.argument, depth + 1)
    if (node.type === 'ImportExpression') return moduleName(node.source.value)
    if (node.type === 'NewExpression' && kind(node.callee, depth + 1) === 'udpFactory') return 'udp'
    if (node.type === 'NewExpression' && kind(node.callee, depth + 1) === 'logClass') {
      const options = node.arguments[0]
      if (options?.type === 'ObjectExpression' && options.properties.some(item =>
        item.type === 'Property' && property(item) === 'sync' && item.value.value === true)) return 'log'
    }
    if (node.type === 'CallExpression') {
      const callee = kind(node.callee, depth + 1)
      if (callee === 'udpFactory') return 'udp'
      if (callee === 'openDir' || callee === 'openDirSync') return 'dir'
      if (callee === 'require') return moduleName(node.arguments[0]?.value)
      if (callee === 'temporary') return 'directory'
    }
    return frames.get(node)
  }

  // 函数作为回调传给未知代码时保留原同步边界，不能把 Promise 交给要求即时返回的调用者。
  for (const { node, parent } of identifiers) {
    if (parent.type === 'CallExpression' && parent.callee === node) continue
    const frame = kind(node)
    if (frame?.node && !frame.node.async) frame.callable = false
  }
  for (const call of calls) {
    const { node, owner } = call
    const callee = kind(node.callee)
    if (node.type === 'NewExpression') {
      if (!memory && kind(node) === 'log') {
        call.operation = true
        owner.active = true
      }
      continue
    }
    if (callee?.node) {
      callee.calls.push(call)
      continue
    }
    const name = node.arguments[0]?.value
    if (callee === 'hostMethod' && node.callee.type === 'MemberExpression' && (!memory || kind(node.callee.object) === 'udp')) {
      call.receiver = node.callee.object
      owner.active = true
      continue
    }
    if (callee === 'usage' || (!memory && ['operation', 'temporary', 'openDirSync'].includes(callee)) ||
        (callee === 'require' && typeof name === 'string' && depends?.(name))) {
      call.operation = true
      owner.active = true
    }
  }
  // 局部函数的调用者也要等待。反向排除无法暂停的同步边界，再沿调用图传播。
  let changed
  do {
    changed = false
    for (const frame of frames.values()) {
      if (frame.node.async || !frame.callable) continue
      if (!frame.calls.length || frame.calls.some(call => !call.owner.callable)) {
        frame.callable = false
        changed = true
      }
    }
  } while (changed)
  do {
    changed = false
    for (const frame of frames.values()) {
      if (frame.node.async || !frame.callable || !frame.active) continue
      for (const call of frame.calls) {
        call.wait = true
        if (!call.owner.active) {
          call.owner.active = true
          changed = true
        }
      }
    }
  } while (changed)
  let name = '__hostCall'
  while (source.includes(name)) name += '_'
  const edits = new Map()
  function insert(index, text, before = false) {
    const existing = edits.get(index) ?? ''
    edits.set(index, before ? text + existing : existing + text)
  }
  for (const { node, owner, operation, wait, receiver } of calls) {
    if (!owner.callable || (!operation && !wait && !receiver)) continue
    insert(node.start, '(await ')
    if (receiver) {
      insert(receiver.start, name + '.receiver(')
      insert(receiver.end, ')')
    }
    if (operation) {
      const construct = node.type === 'NewExpression'
      insert(node.callee.start, (construct ? '(' : '') + name + '(')
      insert(node.callee.end, construct ? '))' : ')')
    }
    insert(node.end, ')', true)
  }
  if (!edits.size) return
  for (const { node, callable, active } of frames.values()) {
    if (!node.async && callable && active) insert(node.start, 'async ')
  }
  // 新括号不能与上一条依赖自动分号插入的语句拼成一次函数调用。
  for (const start of statements) if (edits.get(start)?.startsWith('(')) insert(start, ';', true)
  for (const [index, value] of [...edits].sort(([a], [b]) => b - a)) {
    source = source.slice(0, index) + value + source.slice(index)
  }
  return { source, name, suspends: root.active }
}
