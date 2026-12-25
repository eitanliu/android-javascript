import { parse } from 'acorn'
import { fileNames } from './host-sync'
import { identityChanges, usageQueries } from './process-info'

const functions = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])
const processCalls = new Set(['chdir', 'loadEnvFile'])
const atomicCalls = new Set(['load', 'store', 'add', 'sub', 'and', 'or', 'xor', 'exchange', 'compareExchange', 'wait', 'notify'])
const databaseCalls = new Set([
  'open', 'exec', 'close', 'enableDefensive', 'serialize', 'deserialize', 'applyChangeset',
  'function', 'aggregate', 'setAuthorizer', 'dispose',
])
const statementCalls = new Set(['run', 'get', 'all', 'iterate', 'close', 'dispose'])
const arrayCallbacks = new Set([
  'forEach', 'map', 'flatMap', 'filter', 'some', 'every',
  'find', 'findIndex', 'findLast', 'findLastIndex', 'reduce', 'reduceRight', 'sort', 'toSorted',
])
const datagramCalls = new Set([
  'bindSync', 'connectSync', 'addMembership', 'dropMembership',
  'addSourceSpecificMembership', 'dropSourceSpecificMembership',
])
export const socketPattern = /\b(?:bindSync|connectSync|(?:add|drop)(?:SourceSpecific)?Membership|exportKeyingMaterial)\b/
export const randomPattern = /\b(?:randomBytes|prng|pseudoRandomBytes|rng|randomFillSync|getRandomValues|checkPrimeSync|generatePrimeSync|createDiffieHellman|DiffieHellman)\b/
export const processPattern = /\b(?:setuid|seteuid|setgid|setegid|setgroups|initgroups|setPriority|getPriority)\b/

function property(node) {
  const key = node.property ?? node.key
  if (!node.computed) return key?.name ?? key?.value
  if (key?.type === 'Literal') return key.value
  if (key?.type === 'MemberExpression' && key.object.name === 'Symbol' && key.property.name === 'dispose') return 'dispose'
}

function moduleName(name) {
  if (name === 'node:sqlite') return 'sqlite'
  if (name === 'fs' || name === 'node:fs') return 'fs'
  if (name === 'fs/promises' || name === 'node:fs/promises') return 'promises'
  if (name === 'dgram' || name === 'node:dgram') return 'dgram'
  if (name === 'tls' || name === 'node:tls') return 'tls'
  if (name === 'process' || name === 'node:process') return 'process'
  if (name === 'os' || name === 'node:os') return 'os'
  if (name === 'crypto' || name === 'node:crypto') return 'crypto'
  if (name === 'zlib' || name === 'node:zlib') return 'zlib'
  if (typeof name === 'string' && /^(?:node:)?assert(?:\/strict)?$/.test(name)) return 'assert'
}

function builtinMember(kind, key) {
  if (kind === 'sqlite' && key === 'default') return 'sqlite'
  if (kind === 'sqlite' && key === 'DatabaseSync') return 'sqliteClass'
  if (kind === 'sqliteDb') {
    if (key === 'prepare') return 'sqlitePrepare'
    if (key === 'createSession') return 'sqliteSessionFactory'
    if (key === 'createTagStore') return 'sqliteTagFactory'
    if (databaseCalls.has(key)) return 'sqliteCall'
  }
  if ((kind === 'sqliteStatement' || kind === 'sqliteTag') && statementCalls.has(key)) return 'sqliteCall'
  if (kind === 'sqliteSession' && ['changeset', 'patchset', 'close', 'dispose'].includes(key)) return 'sqliteCall'
  if (kind === 'atomics' && atomicCalls.has(key)) return 'atomic'
  if (kind?.codecKeys) {
    if (key === undefined || kind.codecKeys.has(String(key)) || kind.codecKeys.has(undefined)) return 'codec'
    return
  }
  if (kind === 'zlib') {
    if (key === 'default') return kind
    if (key === undefined || ['brotliCompressSync', 'brotliDecompressSync', 'zstdCompressSync'].includes(key)) return 'codec'
  }
  if (kind?.exposed?.has(key)) return 'published'
  if (kind === 'assert' && key === 'strict') return 'assert'
  if (kind === 'fs' && (key === 'readdirSync' || key === 'globSync')) return 'filesArray'
  if (kind === 'promises' && key === 'readdir') return 'asyncArray'
  if (kind === 'array' && ['slice', 'map', 'flatMap', 'filter', 'sort', 'toSorted', 'reverse', 'toReversed'].includes(key)) {
    return 'asyncArray'
  }
  if (kind === 'arrayConstructor' && (key === 'from' || key === 'of')) return 'asyncArray'
  if (kind === 'objectConstructor' && ['keys', 'values', 'entries'].includes(key)) return 'asyncArray'
  if (kind === 'process' && (key === 'argv' || key === 'execArgv')) return 'array'
  if (kind === 'crypto' && key === 'webcrypto') return 'webcrypto'
  if ((kind === 'crypto' || kind === 'webcrypto') && key === 'getRandomValues') return 'random'
  if (kind === 'crypto' && ['randomFillSync', 'generatePrimeSync', 'checkPrimeSync', 'createDiffieHellman'].includes(key)) return 'random'
  if (kind === 'crypto' && key === 'DiffieHellman') return 'dhClass'
  if (kind === 'crypto' && ['randomBytes', 'prng', 'pseudoRandomBytes', 'rng'].includes(key)) return 'randomBytes'
  if (kind === 'global' && key === 'process') return 'process'
  if (kind === 'dgram' && (key === 'createSocket' || key === 'Socket')) return 'udpFactory'
  if (kind === 'udp' && datagramCalls.has(key)) return 'hostMethod'
  if (kind === 'tls' && (key === 'connect' || key === 'TLSSocket')) return 'tlsFactory'
  if (kind === 'tls' && (key === 'createServer' || key === 'Server')) return 'tlsServerFactory'
  if (kind === 'tlsSocket' && key === 'connect') return 'tlsFactory'
  if (kind === 'tlsSocket' && key === 'exportKeyingMaterial') return 'hostMethod'
  if (kind === 'process' && key === 'getBuiltinModule') return 'require'
  if (kind === 'process' && identityChanges.has(key)) return 'control'
  if (kind === 'os' && (key === 'getPriority' || key === 'setPriority')) return 'control'
  if (kind === 'process' && key === 'memoryUsage') return 'memoryUsage'
  if (kind === 'memoryUsage' && key === 'rss') return 'usage'
  if (kind === 'process' && usageQueries.has(key)) return 'usage'
  if (kind === 'process' && key === 'report') return 'report'
  if (kind === 'report' && ['getReport', 'writeReport'].includes(key)) return 'reportCall'
  if (kind === 'fs' && key === 'promises') return 'promises'
  if (kind === 'promises' && key === 'opendir') return 'openDir'
  if (kind === 'fs' && key === 'opendirSync') return 'openDirSync'
  if (kind === 'dir' && key === 'readSyncRecursive') return 'hostMethod'
  if (kind === 'process' && processCalls.has(key)) return 'operation'
  if (kind === 'fs' && key === 'mkdtempDisposableSync') return 'temporary'
  if (kind === 'fs' && key === 'Utf8Stream') return 'logClass'
  if (kind === 'log' && ['write', 'reopen', 'flushSync', 'end', 'destroy'].includes(key)) return 'hostMethod'
  if (kind === 'asyncLog' && key === 'flushSync') return 'hostMethod'
  if (kind === 'fs' && fileNames.has(key)) return 'operation'
  if (kind === 'directory' && (key === 'remove' || key === 'dispose')) return 'operation'
  if (kind === 'operation' && key === 'native') return 'operation'
  if (['fs', 'process', 'os', 'dgram', 'tls', 'crypto', 'assert', 'promises'].includes(kind) && key === 'default') return kind
}

// 只转换有静态来源的调用。单独收集作用域，避免同名参数、字符串和普通对象误触发。
export function prepareCalls(source, depends, module = false, memory = false, globalKind, lazyReads = false) {
  function member(owner, key) {
    if (lazyReads && owner === 'fs' && key === 'readFileSync') return 'moduleRead'
    return builtinMember(owner, key)
  }
  if (!source.includes('Atomics') && !socketPattern.test(source) && !randomPattern.test(source) && !processPattern.test(source) && !(globalKind && source.includes('(')) &&
      !/Sync\b|\b(?:chdir|loadEnvFile|getReport|writeReport|Utf8Stream|readSyncRecursive|availableMemory|cpuUsage|threadCpuUsage|resourceUsage|memoryUsage|import)\b|\brequire\s*\(/.test(source)) return
  let program
  try {
    program = parse(source, {
      ecmaVersion: 'latest', sourceType: module ? 'module' : 'script',
      allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true,
    })
  } catch (error) {
    if (!module && /\b(?:import|export)\b/.test(source)) return prepareCalls(source, depends, true, memory, globalKind, lazyReads)
    throw error
  }
  const scopes = new WeakMap()
  const frames = new Map()
  const calls = []
  const identifiers = []
  const statements = new Set()
  const exported = new Map()
  const exportReferences = new WeakSet()
  const callbackReferences = new WeakSet()
  const root = { node: program, callable: true, active: false, calls: [] }
  const globals = new Map([
    ['process', 'process'], ['globalThis', 'global'], ['global', 'global'], ['require', 'require'],
    ['Array', 'arrayConstructor'], ['Object', 'objectConstructor'], ['Reflect', 'reflect'], ['Atomics', 'atomics'],
  ])
  const assigned = new Map()
  const databaseFields = new Set()
  const statementFactories = new Set()
  let importsSqlite = false
  root.scope = { names: new Map() }
  function dependency(name, mode) {
    if (typeof name !== 'string') return
    if (name === 'node:sqlite') importsSqlite = true
    return moduleName(name) ?? depends?.(name, mode)
  }
  function expose(key, value) {
    if (!value || typeof key !== 'string') return
    exported.set(key, value)
    exportReferences.add(value)
  }
  function moduleExports(node) {
    return node?.type === 'MemberExpression' && node.object.name === 'module' && property(node) === 'exports'
  }
  function exportsOf(node) {
    if (node.type === 'AssignmentExpression' && node.operator === '=') {
      const { left, right } = node
      if (moduleExports(left)) {
        if (right.type === 'ObjectExpression') {
          for (const prop of right.properties) {
            if (prop.type === 'Property' && prop.kind === 'init') expose(property(prop), prop.value)
          }
        } else expose('default', right)
      } else if (left.type === 'MemberExpression' && (left.object.name === 'exports' || moduleExports(left.object))) {
        expose(property(left), right)
      }
    }
    if (node.type === 'ExportDefaultDeclaration') expose('default', node.declaration)
    if (node.type === 'ExportNamedDeclaration' && node.declaration) {
      const value = node.declaration
      if (value.type === 'FunctionDeclaration') expose(value.id?.name, value)
      if (value.type === 'VariableDeclaration') for (const item of value.declarations) expose(item.id.name, item.init)
    }
  }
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
    else if (pattern.type === 'ArrayPattern') {
      pattern.elements.forEach((item, index) => bind(item, scope, value, [...fields, index]))
    }
  }
  function walk(node, parent, scope, owner) {
    if (!node?.type) return
    if (owner === root) exportsOf(node)
    if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') bind(node.id, scope, node)
    if (functions.has(node.type)) {
      const local = exportReferences.has(node) || node.type === 'FunctionDeclaration' ||
        (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') ||
        (parent.type === 'CallExpression' && parent.callee === node)
      const frame = {
        node, callable: !node.generator && (node.async || local), active: false, calls: [],
        start: parent.type === 'Property' && parent.method ? parent.start : node.start,
        method: parent.type === 'MethodDefinition' ? property(parent) : undefined,
        delegate: parent.type === 'CallExpression' && parent.arguments.includes(node) &&
          parent.callee.type === 'MemberExpression' && onThis(parent.callee),
      }
      frames.set(node, frame)
      scope = { parent: scope, names: new Map() }
      frame.scope = scope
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
    if (node.type === 'VariableDeclarator') {
      const target = parent.kind === 'var' ? owner.scope : scope
      bind(node.id, target, node.init)
      // 从编解码函数表中逐行解构时，只标记包含 WASM 同步方法的列。
      if (node.id.type === 'ArrayPattern' && scope.rows) {
        node.id.elements.forEach((item, index) => {
          if (item?.type === 'Identifier') target.names.get(item.name).column = scope.rows.map(row => row?.elements?.[index])
        })
      }
      if (parent.kind === 'const' && node.id.type === 'Identifier') scope.names.get(node.id.name).constant = true
    }
    if (node.type === 'ForOfStatement' && node.right.type === 'ArrayExpression') scope.rows = node.right.elements
    if (owner === root && node.type === 'AssignmentExpression' && node.operator === '=' &&
        parent.type === 'ExpressionStatement' && scope === root.scope && node.left.type === 'MemberExpression' &&
        ['globalThis', 'global'].includes(node.left.object.name) && typeof property(node.left) === 'string') {
      assigned.set(property(node.left), node.right)
    }
    if (node.type === 'ImportDeclaration') {
      const kind = dependency(node.source.value, 'import')
      for (const item of node.specifiers) {
        const field = item.type === 'ImportSpecifier' ? [item.imported.name ?? item.imported.value] : []
        bind(item.local, scope, kind, field)
      }
    }
    if (node.type === 'CallExpression' || node.type === 'NewExpression') calls.push({ node, owner })
    if (node.type === 'TaggedTemplateExpression') {
      calls.push({ node: { ...node, callee: node.tag, arguments: [] }, owner })
    }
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
  function onThis(node) {
    while (node?.type === 'MemberExpression') node = node.object
    return node?.type === 'ThisExpression'
  }
  walk(program, null, root.scope, root)

  function globalBinding(name, node) {
    const value = assigned.get(name)
    if (value && value.end <= node.start) return kind(value)
    return globals.get(name) ?? globalKind?.(name)
  }
  // 只读取字面量、字符串拼接和词法常量。访问器与可变属性留给原脚本求值。
  const texts = new WeakMap()
  function staticText(node) {
    if (!node) return
    if (texts.has(node)) return texts.get(node)
    texts.set(node, undefined)
    let value
    if (node.type === 'Literal' && typeof node.value === 'string') value = node.value
    if (node.type === 'Identifier') {
      for (let scope = scopes.get(node); scope; scope = scope.parent) {
        const binding = scope.names.get(node.name)
        if (!binding) continue
        if (binding.constant) value = staticText(binding.value)
        break
      }
    }
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      const left = staticText(node.left)
      const right = staticText(node.right)
      if (left !== undefined && right !== undefined) value = left + right
    }
    if (node.type === 'TemplateLiteral') {
      value = node.quasis[0].value.cooked
      for (const [index, part] of node.expressions.entries()) {
        const text = staticText(part)
        if (text === undefined) return
        value += text + node.quasis[index + 1].value.cooked
      }
    }
    texts.set(node, value)
    return value
  }
  function methodName(node) {
    return property(node) ?? (node.computed ? staticText(node.property) : undefined)
  }
  function indirect(kind) {
    return ['usage', 'memoryUsage', 'control', 'reportCall', 'published', 'random', 'codec', 'moduleRead', 'atomic'].includes(kind) ||
      (!memory && ['operation', 'temporary', 'openDirSync', 'filesArray'].includes(kind))
  }
  // 跟踪实际递归链，循环别名在重入时停止，合法别名不设层数上限。
  const resolving = new WeakSet()
  const codecTables = new WeakMap()
  function kind(node) {
    if (!node) return
    if (typeof node === 'string' || node.exposed) return node
    if (resolving.has(node)) return
    resolving.add(node)
    try {
      return resolveKind(node)
    } finally {
      resolving.delete(node)
    }
  }
  function resolveKind(node) {
    if (node.type === 'ObjectExpression' || node.type === 'ArrayExpression') {
      if (codecTables.has(node)) return codecTables.get(node)
      const codecKeys = new Set()
      if (node.type === 'ArrayExpression') {
        node.elements.forEach((item, index) => {
          if (kind(item) === 'codec') codecKeys.add(String(index))
        })
      } else {
        for (const prop of node.properties) {
          if (prop.type !== 'Property' || prop.kind !== 'init') continue
          const name = methodName(prop)
          const key = name === undefined ? undefined : String(name)
          if (kind(prop.value) === 'codec') codecKeys.add(key)
          else codecKeys.delete(key)
        }
      }
      const table = codecKeys.size ? { codecKeys } : node.type === 'ArrayExpression' ? 'array' : undefined
      codecTables.set(node, table)
      return table
    }
    if (node.type === 'ConditionalExpression' && (kind(node.consequent) === 'codec' || kind(node.alternate) === 'codec')) {
      return 'codec'
    }
    if (node.type === 'Identifier') {
      for (let scope = scopes.get(node); scope; scope = scope.parent) {
        if (!scope.names.has(node.name)) continue
        const { value, fields, column, codec } = scope.names.get(node.name)
        if (codec || column?.some(item => kind(item) === 'codec')) return 'codec'
        return fields.reduce(member, kind(value))
      }
      return globalBinding(node.name, node)
    }
    if (node.type === 'MemberExpression') {
      const owner = kind(node.object)
      const key = methodName(node)
      if (node.object.type === 'ThisExpression') {
        if (databaseFields.has(key)) return 'sqliteDb'
        if (statementFactories.has(key)) return 'sqlitePrepare'
      }
      if (owner === 'global' && typeof key === 'string') return globalBinding(key, node)
      return member(owner, key)
    }
    if (node.type === 'AssignmentExpression' && node.operator === '=') return kind(node.right)
    if (node.type === 'ChainExpression' || node.type === 'AwaitExpression') return kind(node.expression ?? node.argument)
    if (node.type === 'ImportExpression') return dependency(staticText(node.source), 'import')
    if (node.type === 'NewExpression' && kind(node.callee) === 'sqliteClass') return 'sqliteDb'
    if (node.type === 'NewExpression' && kind(node.callee) === 'udpFactory') return 'udp'
    if (node.type === 'NewExpression' && kind(node.callee) === 'tlsFactory') return 'tlsSocket'
    if (node.type === 'NewExpression' && kind(node.callee) === 'logClass') {
      const options = node.arguments[0]
      if (!options) return 'asyncLog'
      if (options.type !== 'ObjectExpression') return 'log'
      for (const item of options.properties) {
        if (item.type === 'SpreadElement' || item.computed) return 'log'
        if (property(item) === 'sync' && item.value.value !== false) return 'log'
      }
      return 'asyncLog'
    }
    if (node.type === 'CallExpression') {
      if (node.callee.type === 'MemberExpression' && methodName(node.callee) === 'get' &&
          kind(node.callee.object) === 'reflect' && kind(node.arguments[0]) === 'zlib') {
        return member('zlib', staticText(node.arguments[1]))
      }
      if (node.callee.type === 'MemberExpression' && methodName(node.callee) === 'bind') {
        const target = kind(node.callee.object)
        if (indirect(target)) return target
      }
      const callee = kind(node.callee)
      if (callee === 'sqlitePrepare') return 'sqliteStatement'
      if (callee === 'sqliteTagFactory') return 'sqliteTag'
      if (callee === 'sqliteSessionFactory') return 'sqliteSession'
      if (callee === 'filesArray' || callee === 'asyncArray') return 'array'
      if (callee === 'udpFactory') return 'udp'
      if (callee === 'tlsFactory') return 'tlsSocket'
      if (callee === 'openDir' || callee === 'openDirSync') return 'dir'
      if (callee === 'require') return dependency(staticText(node.arguments[0]))
      if (callee === 'temporary') return 'directory'
    }
    return frames.get(node)
  }

  // 数据库封装类常把连接保存在字段中，缓存方法同步返回尚未使用的语句。
  // 只在实际导入内置模块的源码中跟踪成对出现的 prepare 和 exec 调用。
  if (source.includes('node:sqlite')) {
    const prepared = new Map()
    const executed = new Set()
    for (const { node, owner } of calls) {
      if (node.callee.type === 'Identifier' && kind(node.callee) === 'require') dependency(staticText(node.arguments[0]))
      if (node.callee.type !== 'MemberExpression') continue
      const field = node.callee.object
      if (field.type !== 'MemberExpression' || field.object.type !== 'ThisExpression') continue
      const key = methodName(field)
      if (typeof key !== 'string') continue
      if (methodName(node.callee) === 'prepare') prepared.set(key, owner.method)
      if (methodName(node.callee) === 'exec') executed.add(key)
    }
    if (importsSqlite) {
      for (const [field, method] of prepared) {
        if (!executed.has(field)) continue
        databaseFields.add(field)
        if (method) statementFactories.add(method)
      }
    }
  }

  // 只跟踪可定位的本地函数参数，不执行用户代码，也不改变未知回调的同步边界。
  for (const { node } of calls) {
    if (node.type !== 'CallExpression') continue
    const frame = kind(node.callee)
    if (!frame?.callable) continue
    for (const [index, argument] of node.arguments.entries()) {
      if (argument.type === 'SpreadElement') break
      const param = frame.node.params[index]
      if (param?.type === 'Identifier' && kind(argument) === 'codec') frame.scope.names.get(param.name).codec = true
    }
  }
  for (const value of exported.values()) {
    const frame = kind(value)
    if (frame?.node) frame.exported = true
  }
  // 握手监听器的返回值不会交给连接调用方，允许内联监听器在握手后等待本连接的系统结果。
  for (const { node } of calls) {
    const listener = frames.get(node.arguments.at(-1))
    if (!listener || listener.node.generator) continue
    const callee = kind(node.callee)
    if (callee !== 'tlsFactory' && callee !== 'tlsServerFactory') continue
    listener.callable = true
    listener.detached = true
    if (callee === 'tlsServerFactory') bind(listener.node.params[0], listener.scope, 'tlsSocket')
  }
  for (const call of calls) {
    const { node } = call
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') continue
    const target = kind(node.callee.object)
    const method = methodName(node.callee)
    if (target === 'array' && arrayCallbacks.has(method)) call.adapter = 'array'
    else if (target === 'arrayConstructor' && method === 'from') call.adapter = 'from'
    else if (target === 'assert' && ['throws', 'doesNotThrow'].includes(method)) call.adapter = 'assert'
    else continue
    const fn = node.arguments[call.adapter === 'from' ? 1 : 0]
    const frame = kind(fn)
    if (indirect(frame)) {
      call.receiver = node.callee.object
      call.owner.active = true
      continue
    }
    if (!frame?.node || frame.node.async || frame.node.generator) continue
    frame.callable = true
    frame.calls.push(call)
    callbackReferences.add(fn)
  }

  // 函数作为回调传给未知代码时保留原同步边界，不能把 Promise 交给要求即时返回的调用者。
  for (const { node, parent } of identifiers) {
    if (parent.type === 'CallExpression' && parent.callee === node) continue
    if (exportReferences.has(node) || callbackReferences.has(node)) continue
    const frame = kind(node)
    if (frame?.node && !frame.node.async) frame.callable = false
  }
  for (const call of calls) {
    const { node, owner } = call
    const callee = kind(node.callee)
    if (node.type === 'NewExpression') {
      if (callee === 'dhClass' || callee === 'sqliteClass' || (!memory && kind(node) === 'log')) {
        call.operation = true
        owner.active = true
      }
      continue
    }
    if (callee?.node) {
      callee.calls.push(call)
      continue
    }
    if (node.callee.type === 'MemberExpression') {
      const fn = node.callee.object
      const target = kind(fn)
      const method = methodName(node.callee)
      if (callee === 'codec' && target?.codecKeys) {
        call.receiver = fn
        call.adapter = 'codecTable'
        owner.active = true
        continue
      }
      if (method === 'bind' && indirect(target)) {
        call.binding = fn
        continue
      }
      if ((method === 'call' || method === 'apply') && indirect(target)) {
        call.target = fn
      } else if (target === 'reflect' && method === 'apply' && indirect(kind(node.arguments[0]))) {
        call.target = node.arguments[0]
      }
      if (call.target) {
        call.operation = true
        owner.active = true
        continue
      }
    }
    const name = callee === 'require' ? staticText(node.arguments[0]) : undefined
    if (node.callee.type === 'MemberExpression' && (['sqliteCall', 'sqlitePrepare', 'sqliteSessionFactory'].includes(callee) ||
        callee === 'hostMethod' && (!memory || ['udp', 'tlsSocket'].includes(kind(node.callee.object))))) {
      if (owner.delegate && !owner.node.generator && callee === 'sqliteCall') {
        owner.callable = true
        owner.detached = true
      }
      call.receiver = node.callee.object
      owner.active = true
      continue
    }
    if (callee === 'usage' || callee === 'memoryUsage' || callee === 'control' || callee === 'reportCall' || callee === 'published' ||
        callee === 'codec' || callee === 'moduleRead' || callee === 'atomic' || callee === 'random' || (callee === 'randomBytes' && node.arguments.length <= 1) ||
        callee?.exposed?.has('default') ||
        (!memory && ['operation', 'temporary', 'openDirSync', 'filesArray'].includes(callee)) ||
        (callee === 'require' && typeof name === 'string' && depends?.(name)?.suspends)) {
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
      if ((!frame.exported && !frame.detached && !frame.calls.length) || frame.calls.some(call => !call.owner.callable)) {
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
        if (call.adapter) call.receiver = call.node.callee.object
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
  for (const { node, owner, operation, wait, receiver, adapter, binding, target } of calls) {
    if (binding) {
      insert(binding.start, name + '.binding(')
      insert(binding.end, ')')
      continue
    }
    if (!owner.callable || (!operation && !wait && !receiver)) continue
    insert(node.start, '(await ')
    if (receiver) {
      insert(receiver.start, name + '.' + (adapter ?? 'receiver') + '(')
      insert(receiver.end, ')')
    }
    if (operation) {
      const construct = node.type === 'NewExpression'
      const fn = target ?? node.callee
      insert(fn.start, (construct ? '(' : '') + name + '(')
      insert(fn.end, construct ? '))' : ')')
    }
    insert(node.end, ')', true)
  }
  if (!edits.size) return
  for (const { node, callable, active, start } of frames.values()) {
    if (!node.async && callable && active) insert(start, 'async ')
  }
  // 新括号不能与上一条依赖自动分号插入的语句拼成一次函数调用。
  for (const start of statements) if (edits.get(start)?.startsWith('(')) insert(start, ';', true)
  const pieces = []
  let cursor = 0
  for (const [index, value] of [...edits].sort(([a], [b]) => a - b)) {
    pieces.push(source.slice(cursor, index), value)
    cursor = index
  }
  pieces.push(source.slice(cursor))
  const exposed = new Set()
  for (const [key, value] of exported) {
    const frame = kind(value)
    if (frame?.node && frame.callable && frame.active && !frame.node.async) exposed.add(key)
  }
  return { source: pieces.join(''), name, suspends: root.active, exposed }
}
