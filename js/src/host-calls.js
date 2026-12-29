import { parse } from 'acorn'
import { fileNames } from './host-sync'
import { identityChanges, usageQueries } from './process-info'
import { sqliteMember, sqliteParameters, sqliteReceivers } from './sqlite/host-calls'

const functions = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])
const processCalls = new Set(['chdir', 'loadEnvFile'])
const atomicCalls = new Set(['load', 'store', 'add', 'sub', 'and', 'or', 'xor', 'exchange', 'compareExchange', 'wait', 'notify'])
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
export const contextPattern = /\b(?:runInContext|runInNewContext|compileFunction)\b/
export const inspectorPattern = /\b(?:inspector|waitForDebugger)\b/

function property(node) {
  const key = node.property ?? node.key
  if (!node.computed) return key?.name ?? key?.value
  if (key?.type === 'Literal') return key.value
  if (key?.type === 'MemberExpression' && key.object.name === 'Symbol' && key.property.name === 'dispose') return 'dispose'
}

function moduleName(name) {
  if (name === 'node:module' || name === 'module') return 'moduleApi'
  if (typeof name === 'string' && /^(?:node:)?inspector(?:\/promises)?$/.test(name)) return 'inspector'
  if (name === 'node:vm' || name === 'vm') return 'vm'
  if (name === 'node:sqlite') return 'sqlite'
  if (name === 'child_process' || name === 'node:child_process') return 'child_process'
  if (name === 'fs' || name === 'node:fs') return 'fs'
  if (name === 'fs/promises' || name === 'node:fs/promises') return 'promises'
  if (name === 'stream/iter' || name === 'node:stream/iter') return 'streamIterator'
  if (name === 'dgram' || name === 'node:dgram') return 'dgram'
  if (name === 'tls' || name === 'node:tls') return 'tls'
  if (name === 'https' || name === 'node:https') return 'https'
  if (name === 'process' || name === 'node:process') return 'process'
  if (name === 'os' || name === 'node:os') return 'os'
  if (name === 'crypto' || name === 'node:crypto') return 'crypto'
  if (name === 'zlib' || name === 'node:zlib' || name === 'zlib/iter' || name === 'node:zlib/iter') return 'zlib'
  if (typeof name === 'string' && /^(?:node:)?assert(?:\/strict)?$/.test(name)) return 'assert'
}

function builtinMember(kind, key) {
  if (kind === 'streamIterator') {
    if (key === 'default' || key === 'Stream') return kind
    if (['arraySync', 'arrayBufferSync', 'bytesSync', 'textSync'].includes(key)) return 'byteConsumer'
  }
  if (kind === 'promises' && key === 'open') return 'openFile'
  if (kind === 'fileHandle' && key === 'pullSync') return 'filePull'
  if (kind === 'moduleApi') {
    if (key === 'default' || key === 'Module') return kind
    if (key === 'stripTypeScriptTypes') return 'stripTypes'
  }
  if (kind === 'inspector') {
    if (key === 'default') return kind
    if (key === 'open') return 'inspectorOpen'
    if (key === 'close' || key === 'waitForDebugger') return 'control'
  }
  if (kind === 'inspectorHandle' && key === 'dispose') return 'control'
  if (kind === 'vm' && key === 'default') return 'vm'
  if (kind === 'vm' && key === 'compileFunction') return 'vmCompiler'
  if (kind === 'vm' && (key === 'Script' || key === 'createScript')) return 'scriptFactory'
  if (kind === 'vm' && (key === 'runInContext' || key === 'runInNewContext')) return 'control'
  if (kind === 'vmScript' && (key === 'runInContext' || key === 'runInNewContext')) return 'hostMethod'
  if (kind === 'child_process') {
    if (key === 'default') return kind
    if (['spawnSync', 'execSync', 'execFileSync'].includes(key)) return 'control'
  }
  if (kind === 'sqlite' && key === 'default') return 'sqlite'
  if (kind === 'sqlite' && key === 'DatabaseSync') return 'sqliteClass'
  if (kind === 'sqliteDb' && key === 'open') return 'sqliteOpen'
  if (kind === 'atomics' && atomicCalls.has(key)) return 'atomic'
  if (kind?.codecKeys) {
    if (key === undefined || kind.codecKeys.has(String(key)) || kind.codecKeys.has(undefined)) return 'codec'
    return
  }
  if (kind === 'zlib') {
    if (key === 'default') return kind
    if (key === undefined || ['brotliCompressSync', 'brotliDecompressSync', 'zstdCompressSync', 'zstdDecompressSync',
      'compressBrotliSync', 'decompressBrotliSync', 'compressZstdSync', 'decompressZstdSync'].includes(key)) return 'codec'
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
  if (kind === 'https' && key === 'Agent') return 'httpsAgentClass'
  if (kind === 'https' && key === 'globalAgent') return 'httpsAgent'
  if (kind === 'httpsAgent' && key === 'createConnection') return 'tlsFactory'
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
  if (['fs', 'process', 'os', 'dgram', 'tls', 'https', 'crypto', 'assert', 'promises'].includes(kind) && key === 'default') return kind
}

// 只转换有静态来源的调用。单独收集作用域，避免同名参数、字符串和普通对象误触发。
export function prepareCalls(source, depends, module = false, memory = false, globalKind, lazyReads = false, mounted = false,
  nativeSqlite = false) {
  function member(owner, key) {
    if (lazyReads && owner === 'fs' && key === 'readFileSync') return 'moduleRead'
    if (nativeSqlite) {
      const method = sqliteMember(owner, key)
      if (method) return method
    }
    return builtinMember(owner, key)
  }
  if (!source.includes('Atomics') && !socketPattern.test(source) && !randomPattern.test(source) &&
      !processPattern.test(source) && !contextPattern.test(source) && !inspectorPattern.test(source) &&
      !(globalKind && source.includes('(')) &&
      !/Sync\b|\b(?:await|Promise|then|catch|finally|chdir|loadEnvFile|getReport|writeReport|Utf8Stream|readSyncRecursive|availableMemory|cpuUsage|threadCpuUsage|resourceUsage|memoryUsage|import)\b|\brequire\s*\(/.test(source)) return
  let program
  try {
    program = parse(source, {
      ecmaVersion: 'latest', sourceType: module ? 'module' : 'script',
      allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true,
    })
  } catch (error) {
    if (!module && /\b(?:import|export)\b/.test(source)) {
      return prepareCalls(source, depends, true, memory, globalKind, lazyReads, mounted, nativeSqlite)
    }
    throw error
  }
  const scopes = new WeakMap()
  const frames = new Map()
  const calls = []
  const identifiers = []
  const awaited = new WeakSet()
  const scheduled = new WeakSet()
  const standalone = new WeakSet()
  const defaults = new Map()
  const statements = new Set()
  const exported = new Map()
  const exportReferences = new WeakSet()
  const callbackReferences = new WeakSet()
  let dynamicScope = false
  const root = { node: program, callable: true, active: false, calls: [] }
  const globals = new Map([
    ['process', 'process'], ['globalThis', 'global'], ['global', 'global'], ['require', 'require'],
    ['Array', 'arrayConstructor'], ['Object', 'objectConstructor'], ['Reflect', 'reflect'], ['Atomics', 'atomics'],
    ['Promise', 'promiseConstructor'],
  ])
  const assigned = new Map()
  const sqlite = nativeSqlite && source.includes('node:sqlite') ? sqliteReceivers() : null
  root.scope = { names: new Map() }
  function dependency(name, mode) {
    if (typeof name !== 'string') return
    if (sqlite && name === 'node:sqlite') sqlite.imported = true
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
    sqlite?.visit(node, parent, owner)
    if (node.type === 'WithStatement' || node.type === 'CallExpression' && node.callee.name === 'eval' ||
        node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression' && property(node.left) === 'require' &&
        ['globalThis', 'global', 'module'].includes(node.left.object.name)) {
      dynamicScope = true
    }
    if (owner === root) exportsOf(node)
    if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') bind(node.id, scope, node)
    if (functions.has(node.type)) {
      const local = exportReferences.has(node) || node.type === 'FunctionDeclaration' ||
        (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') ||
        (parent.type === 'CallExpression' && parent.callee === node)
      const frame = {
        node, callable: !node.generator && (node.async || local), active: false, calls: [],
        start: parent.type === 'Property' && parent.method ? parent.start : node.start,
        parent, enclosing: owner,
      }
      frames.set(node, frame)
      scope = { parent: scope, names: new Map() }
      frame.scope = scope
      owner = frame
      if (node.id) bind(node.id, scope, node)
      for (const param of node.params) {
        bind(param, scope)
        if (param.type === 'Identifier') scope.names.get(param.name).parameter = true
      }
      // 形参中不能出现 await。只处理后续形参不会再读取该默认值的直接构造。
      if (node.body.type === 'BlockStatement') {
        const param = node.params.findLast(item => item.type !== 'Identifier')
        if (param?.type === 'AssignmentPattern' && param.left.type === 'Identifier' &&
            param.right.type === 'NewExpression' && param.right.callee.type === 'Identifier') {
          scopes.set(param.right.callee, scope)
          defaults.set(param.right, param.left.name)
          if (nativeSqlite) scope.names.get(param.left.name).defaultValue = param.right
          calls.push({ node: param.right, owner })
        }
      }
    } else if (node.type === 'BlockStatement' || node.type === 'CatchClause' || node.type === 'ForStatement' ||
        node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
      scope = { parent: scope, names: new Map() }
      if (node.param) bind(node.param, scope)
    }
    scopes.set(node, scope)
    if (node.type === 'ExpressionStatement' && ['Program', 'BlockStatement', 'SwitchCase'].includes(parent.type)) {
      statements.add(node.start)
      if (owner.node.async) {
        standalone.add(node.expression.type === 'ChainExpression' ? node.expression.expression : node.expression)
      }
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
    if (node.type === 'TryStatement' || node.type === 'ForOfStatement' ||
        node.type === 'VariableDeclaration' && node.kind === 'using') owner.cleanup = true
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const returns = parent?.type === 'ReturnStatement' || parent?.type === 'ArrowFunctionExpression' && parent.body === node
      calls.push({ node, owner, returns })
    }
    if (nativeSqlite && node.type === 'TaggedTemplateExpression') {
      calls.push({ node: { ...node, callee: node.tag, arguments: [] }, owner })
    }
    if (node.type === 'CallExpression' && parent?.type === 'AwaitExpression') awaited.add(node.callee)
    if (node.type === 'AwaitExpression') scheduled.add(node.argument.type === 'ChainExpression' ? node.argument.expression : node.argument)
    if (node.type === 'Identifier') identifiers.push({ node, parent, owner })
    for (const [key, child] of Object.entries(node)) {
      if (key === 'params' || key === 'id' || key === 'param' || key === 'specifiers' ||
          (key === 'property' && !node.computed) || (key === 'key' && !node.computed)) continue
      if (node.type === 'PropertyDefinition' || node.type === 'StaticBlock') continue
      if (Array.isArray(child)) {
        for (const item of child) walk(item, node, scope, owner)
      } else if (child?.type) walk(child, node, scope, owner)
    }
  }
  walk(program, null, root.scope, root)

  function bindingOf(node) {
    for (let scope = scopes.get(node); scope; scope = scope.parent) {
      const binding = scope.names.get(node.name)
      if (binding) return binding
    }
  }

  // 立即调用的函数只有一个已知调用点。只接受真实模块加载器或其不可变别名，不从形参名称推断来源。
  function passRequire() {
    if (dynamicScope || assigned.has('require') || globalKind && globalKind('require') !== 'require') return
    const candidates = new Map()
    for (const { node, parent, scope } of frames.values()) {
      if (node.generator || parent.type !== 'CallExpression' || parent.callee !== node || parent.optional ||
          node.params.some(item => item.type !== 'Identifier') ||
          new Set(node.params.map(item => item.name)).size !== node.params.length) continue
      for (const [index, arg] of parent.arguments.entries()) {
        if (arg.type === 'SpreadElement' || index === node.params.length) break
        if (arg.type !== 'Identifier') continue
        const alias = bindingOf(arg)
        const actual = alias?.constant && !alias.fields.length ? alias.value : arg
        if (actual?.type !== 'Identifier' || actual.name !== 'require' || bindingOf(actual)) continue
        const param = scope.names.get(node.params[index].name)
        if (param?.parameter) candidates.set(param, node)
      }
    }
    if (!candidates.size) return
    const unsafe = new WeakSet()
    const used = new Set()
    for (const { node, parent, owner } of identifiers) {
      const binding = bindingOf(node)
      if (!binding && node.name === 'require' && parent.type !== 'CallExpression' &&
          parent.type !== 'VariableDeclarator' && parent.type !== 'MemberExpression') return
      // 参数被改写、转交未知代码或函数可递归重入时，保留原同步边界。
      if (candidates.has(binding)) {
        if (parent.type === 'CallExpression' && parent.callee === node && owner.node === candidates.get(binding)) {
          used.add(binding)
        } else candidates.delete(binding)
      }
      if (binding?.value?.type === 'FunctionExpression') unsafe.add(binding.value)
      if (node.name === 'arguments') {
        for (const frame of candidates.values()) {
          if (node.start > frame.start && node.end < frame.end) unsafe.add(frame)
        }
      }
    }
    for (const [binding, node] of candidates) {
      if (unsafe.has(node) || !used.has(binding)) continue
      binding.value = 'require'
      const frame = frames.get(node)
      frame.loaders ??= []
      frame.loaders.push(node.params.findIndex(param => frame.scope.names.get(param.name) === binding))
    }
  }
  passRequire()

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
    return ['usage', 'memoryUsage', 'control', 'vmCallable', 'inspectorOpen', 'reportCall', 'published', 'random', 'codec', 'moduleRead', 'atomic', 'stripTypes'].includes(kind) ||
      (!memory && ['operation', 'temporary', 'openDirSync', 'filesArray'].includes(kind))
  }
  // 已知的纯擦除选项不改变同步调用边界。展开参数、计算键和运行期传入的模式在实际调用时再判断。
  function mayTransform(args) {
    if (args.some(arg => arg.type === 'SpreadElement')) return true
    const options = args[1]
    if (!options || options.type === 'Literal') return false
    if (options.type !== 'ObjectExpression') return true
    return options.properties.some(item => item.type === 'SpreadElement' || item.computed ||
      (property(item) === 'mode' && staticText(item.value) !== 'strip'))
  }
  function contextCompiler(node) {
    // 普通编译必须保持同步。仅显式的 parsingContext 及可静态解析的常量选项需要转接。
    let options = node.arguments[2]
    const seen = new Set()
    while (options?.type === 'Identifier') {
      if (seen.has(options)) return false
      seen.add(options)
      let scope = scopes.get(options)
      while (scope && !scope.names.has(options.name)) scope = scope.parent
      const binding = scope?.names.get(options.name)
      if (!binding?.constant || binding.fields.length) return false
      options = binding.value
    }
    return options?.type === 'ObjectExpression' && options.properties.some(item =>
      item.type === 'Property' && methodName(item) === 'parsingContext' &&
      !(item.value.type === 'Identifier' && item.value.name === 'undefined'))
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
    if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
      if (kind(node.superClass) === 'sqliteClass' && !node.body.body.some(item => item.kind === 'constructor')) {
        return 'sqliteDerived'
      }
      return
    }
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
        const { value, fields, column, codec, defaultValue } = scope.names.get(node.name)
        if (codec || column?.some(item => kind(item) === 'codec')) return 'codec'
        if (defaultValue && kind(defaultValue) === 'sqliteDb') return 'sqliteDb'
        return fields.reduce(member, kind(value))
      }
      return globalBinding(node.name, node)
    }
    if (node.type === 'MemberExpression') {
      const owner = kind(node.object)
      const key = methodName(node)
      if (sqlite && node.object.type === 'ThisExpression') {
        const field = sqlite.member(node.object, key)
        if (field) return field
      }
      if (owner === 'global' && typeof key === 'string') return globalBinding(key, node)
      return member(owner, key)
    }
    if (node.type === 'AssignmentExpression' && node.operator === '=') return kind(node.right)
    if (node.type === 'ChainExpression' || node.type === 'AwaitExpression') return kind(node.expression ?? node.argument)
    if (node.type === 'ImportExpression') return dependency(staticText(node.source), 'import')
    if (node.type === 'NewExpression' && ['sqliteClass', 'sqliteDerived'].includes(kind(node.callee))) return 'sqliteDb'
    if (node.type === 'NewExpression' && kind(node.callee) === 'udpFactory') return 'udp'
    if (node.type === 'NewExpression' && kind(node.callee) === 'scriptFactory') return 'vmScript'
    if (node.type === 'NewExpression' && kind(node.callee) === 'tlsFactory') return 'tlsSocket'
    if (node.type === 'NewExpression' && kind(node.callee) === 'httpsAgentClass') return 'httpsAgent'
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
      if (callee === 'vmCallable' || (callee === 'vmCompiler' && contextCompiler(node))) return 'vmCallable'
      if (callee === 'filesArray' || callee === 'asyncArray') return 'array'
      if (callee === 'udpFactory') return 'udp'
      if (callee === 'scriptFactory') return 'vmScript'
      if (callee === 'inspectorOpen') return 'inspectorHandle'
      if (callee === 'tlsFactory') return 'tlsSocket'
      if (callee === 'openDir' || callee === 'openDirSync') return 'dir'
      if (callee === 'openFile') return 'fileHandle'
      if (callee === 'require') return dependency(staticText(node.arguments[0]))
      if (callee === 'temporary') return 'directory'
    }
    return frames.get(node)
  }

  sqlite?.resolve(calls, kind, methodName, bindingOf)

  // 回调结果已经被等待，或在异步函数的独立语句中调用。后者只对能追踪全部调用方的同步回调插入等待。
  const discarded = new WeakMap()
  for (const call of calls) {
    if (call.node.type === 'CallExpression' && standalone.has(call.node)) discarded.set(call.node.callee, call)
  }
  for (const { node } of identifiers) {
    for (let scope = scopes.get(node); scope; scope = scope.parent) {
      const binding = scope.names.get(node.name)
      if (!binding) continue
      if (binding.parameter) {
        if (awaited.has(node)) binding.waits = true
        else if (discarded.has(node)) (binding.effects ??= []).push(discarded.get(node))
        else binding.escapes = true
      }
      break
    }
  }
  const effects = []
  // 只跟踪可定位的本地函数参数，不执行用户代码，也不改变未知回调的同步边界。
  for (const { node } of calls) {
    if (node.type !== 'CallExpression') continue
    const frame = kind(node.callee)
    if (!frame?.callable) continue
    for (const [index, argument] of node.arguments.entries()) {
      if (argument.type === 'SpreadElement') break
      const param = frame.node.params[index]
      if (param?.type === 'Identifier' && kind(argument) === 'codec') frame.scope.names.get(param.name).codec = true
      if (param?.type !== 'Identifier') continue
      const binding = frame.scope.names.get(param.name)
      const callback = frames.get(argument)
      if (binding?.effects) {
        if (!callback || argument.async || argument.generator) binding.escapes = true
        else effects.push({ binding, callback, frame })
      } else if (binding?.waits && !binding.escapes && callback && !argument.generator) {
        callback.callable = true
        callback.detached = true
      }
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
  for (const { binding, callback, frame } of effects) {
    if (!frame.callable || frame.exported || binding.escapes) continue
    callback.callable = true
    callback.calls.push(...binding.effects)
  }
  if (nativeSqlite && (sqlite?.imported || globalKind)) sqliteParameters(calls, kind)
  for (const call of calls) {
    const { node, owner } = call
    const callee = kind(node.callee)
    if (node.type === 'NewExpression') {
      if (defaults.has(node) && callee !== 'sqliteClass' && callee !== 'sqliteDerived') continue
      if (callee === 'dhClass' || callee === 'sqliteClass' || callee === 'sqliteDerived' || (!memory && kind(node) === 'log')) {
        call.operation = true
        call.derived = callee === 'sqliteDerived'
        owner.active = true
      }
      continue
    }
    if (callee?.node) {
      callee.calls.push(call)
      continue
    }
    // 只处理直接消费已知 FileHandle 来源的四个入口。迭代器一旦逸出，仍要求真实同步读能力。
    if (!memory && callee === 'byteConsumer' && !optionalReceiver(node) && node.start === node.callee.start) {
      const input = node.arguments[0]
      if (input?.type === 'CallExpression' && !optionalReceiver(input) && input.callee.type === 'MemberExpression' &&
          kind(input.callee) === 'filePull' && input.arguments.length <= 1 &&
          input.arguments[0]?.type !== 'SpreadElement') {
        call.fileSource = input.callee.object
        call.operation = true
        owner.active = true
        continue
      }
    }
    if (node.callee.type === 'MemberExpression') {
      const fn = node.callee.object
      const target = kind(fn)
      const method = methodName(node.callee)
      // Web Crypto 在调用时校验接收者，不能像可解构的 node:crypto 函数那样提取后直接调用。
      if (target === 'webcrypto' && callee === 'random' && method === 'getRandomValues') {
        call.receiver = fn
        call.adapter = 'scheduled'
        owner.active = true
        continue
      }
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
    if (node.callee.type === 'MemberExpression' && (callee === 'sqliteOpen' || callee === 'sqliteCall' ||
        callee === 'sqlitePrepare' || callee === 'sqliteSessionFactory' ||
        callee === 'hostMethod' && (!memory || ['udp', 'tlsSocket', 'vmScript'].includes(kind(node.callee.object))))) {
      if (callee === 'sqliteCall' && sqlite?.delegated(owner)) {
        owner.callable = true
        owner.detached = true
      }
      call.receiver = node.callee.object
      owner.active = true
      continue
    }
    if (callee === 'vmCallable' || (callee === 'vmCompiler' && contextCompiler(node)) ||
        (callee === 'stripTypes' && mayTransform(node.arguments)) ||
        callee === 'usage' || callee === 'memoryUsage' || callee === 'control' || callee === 'inspectorOpen' ||
        callee === 'reportCall' || callee === 'published' ||
        callee === 'codec' || callee === 'moduleRead' || callee === 'atomic' || callee === 'random' || (callee === 'randomBytes' && node.arguments.length <= 1) ||
        callee?.exposed?.has('default') ||
        (!memory && ['operation', 'temporary', 'openDirSync', 'filesArray'].includes(callee)) ||
        (callee === 'require' && typeof name === 'string' && depends?.(name)?.suspends)) {
      call.operation = true
      call.buffered = callee === 'randomBytes' || callee === 'random'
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
  // 注册时可能只保存函数，真正的等待发生在另一处，如队列取出后的 await 或 Promise.race。
  // 不以回调名判断用途。同步路径仍使用原始实现，不把普通返回值变为 Promise。
  const delayed = [...frames.values()].filter(frame => frame.active && !frame.callable)
  // 随机数等已有同步实现的操作，导出函数也要保留原始调用方式。静态入口另用能等待补充数据的副本。
  const buffered = new Set()
  for (const { owner, buffered: ready } of calls) {
    if (ready && owner.exported && owner.callable && !owner.node.async) buffered.add(owner)
  }
  for (const call of calls) {
    if (!call.buffered && (call.operation || call.receiver || call.wait)) buffered.delete(call.owner)
  }
  // 混合卷中的同步接口可能只访问内存中的包。动态消费者保留同步实现，
  // 可等待的调用点沿本地声明链选择同一闭包的异步副本。
  if (mounted) {
    for (const frame of frames.values()) {
      if (frame.active && frame.callable && !frame.node.async && frame.enclosing === root &&
          frame.node.type === 'FunctionDeclaration' && frame.node.id) buffered.add(frame)
    }
  }
  for (const frame of buffered) {
    if (frame.node.type === 'FunctionDeclaration' && !frame.node.id) continue
    frame.deferred = new Map()
    delayed.push(frame)
    for (const call of frame.calls) if (!call.adapter) call.deferredCall = true
  }
  for (const frame of delayed) {
    const { node, parent } = frame
    if (frame.deferred || node.async || node.generator || frame.callable) continue
    if (parent.type === 'NewExpression' && parent.callee === node) continue
    if (parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') continue
    if (parent.type === 'Property' && (parent.kind !== 'init' || parent.method &&
        (parent.computed || property(parent) === '__proto__' || /\bsuper\b/.test(source.slice(node.start, node.end))))) continue
    if (node.type === 'FunctionDeclaration' && !['Program', 'BlockStatement'].includes(parent.type)) continue
    frame.deferred = new Map()
    // 局部辅助函数也只在可等待的副本内沿调用链暂停。普通调用者保留同步边界。
    for (const call of frame.calls) {
      if (call.owner.callable || call.adapter || call.node.type !== 'CallExpression') continue
      call.deferredCall = true
      delayed.push(call.owner)
    }
  }
  for (const { node } of calls) {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') continue
    if (kind(node.callee.object) !== 'promiseConstructor') continue
    const method = methodName(node.callee)
    const first = node.arguments[0]
    if (method === 'resolve' && first) scheduled.add(first)
    if (first?.type === 'ArrayExpression' && ['race', 'all'].includes(method)) {
      for (const item of first.elements) if (item) scheduled.add(item)
    }
    if (first?.type === 'CallExpression' && first.callee.type === 'MemberExpression' &&
        ['race', 'all'].includes(method) && property(first.callee) === 'map' && kind(first.callee.object) === 'array') {
      const mapper = first.arguments[0]
      if (mapper?.type === 'ArrowFunctionExpression' && mapper.expression) scheduled.add(mapper.body)
    }
  }
  // 参数值求出后再核实加载器身份，非运行库提供的实参不能进入可等待副本。
  for (const frame of frames.values()) {
    if (!frame.loaders) continue
    if (!frame.active || !frame.callable || frame.deferred) {
      frame.loaders = undefined
      continue
    }
    frame.deferred = new Map()
    delayed.push(frame)
    if (!frame.node.async) for (const call of frame.calls) call.loaderResult = true
  }
  let name = '__hostCall'
  while (source.includes(name)) name += '_'
  const edits = new Map()
  function insert(index, text, before = false, target = edits) {
    const existing = target.get(index) ?? ''
    target.set(index, before ? text + existing : existing + text)
  }
  function optionalReceiver(node) {
    while (node.type === 'MemberExpression' || node.type === 'CallExpression') {
      if (node.optional) return true
      node = node.object ?? node.callee
    }
    return false
  }
  // 只在需要等待中间值或异常清理时生成 async 副本。直接返回的 Promise 交给消费者等待，
  // 让未进入宿主调用的早退分支继续同步交付，不推迟下游回调。
  for (const { owner, operation, wait, receiver, deferredCall, returns, loaderResult } of calls) {
    if (owner.deferred && (operation || wait || receiver || deferredCall) && (!returns || owner.cleanup || loaderResult)) {
      owner.awaitResult = true
    }
  }
  for (const { node, owner, operation, wait, receiver, adapter, binding, target, derived, deferredCall, fileSource, loaderResult } of calls) {
    if (binding) {
      insert(binding.start, name + '.binding(')
      insert(binding.end, ')')
      continue
    }
    if (!operation && !wait && !receiver && !deferredCall) {
      if (node.type !== 'CallExpression') continue
      const fn = node.callee
      if (scheduled.has(node) && ((fn.type === 'Identifier' && fn.name !== 'eval') ||
          (fn.type === 'CallExpression' && !optionalReceiver(fn)))) {
        insert(fn.start, name + '.awaited(')
        insert(fn.end, ')')
      } else if (fn.type === 'MemberExpression' && property(fn) === 'bind' && kind(fn.object)?.deferred) {
        insert(fn.object.start, name + '.binding(')
        insert(fn.object.end, ')')
      } else if (fn.type === 'MemberExpression' && fn.object.type !== 'Super' && fn.property.type !== 'PrivateIdentifier' &&
          !optionalReceiver(fn.object) &&
          (scheduled.has(node) || ['then', 'catch', 'finally'].includes(property(fn)))) {
        insert(fn.object.start, name + '.scheduled(')
        insert(fn.object.end, ')')
      }
      continue
    }
    if (!owner.callable && !owner.deferred) continue
    const add = (index, text, before) => insert(index, text, before, owner.deferred)
    const parameter = defaults.get(node)
    if (parameter) {
      add(node.start, name + '.optional(')
      const lookup = name + '.defaults'
      add(owner.node.body.start + 1, 'if(' + lookup + '.has(' + parameter + '))' +
        parameter + '=await ' + lookup + '.get(' + parameter + ');')
    } else add(node.start, owner.deferred && !owner.awaitResult ? '(' : '(await ')
    if (receiver) {
      add(receiver.start, name + '.' + (adapter ?? 'receiver') + '(')
      add(receiver.end, ')')
    }
    if (fileSource) {
      // 同一表达式内保留原函数、接收者及参数的求值次序。只把已确认的一对调用交给文件适配器。
      const member = node.callee.type === 'MemberExpression'
      const consumer = member ? node.callee.object : node.callee
      add(consumer.start, name + (member ? '.fileConsumers(' : '.fileConsumer('))
      add(consumer.end, ')')
      add(node.callee.end, '(async (' + name + 'Use,' + name + 'Read)=>' + name + 'Use')
      add(fileSource.start, name + 'Read(')
      add(fileSource.end, ')')
      add(node.end, ')', true)
    } else if (deferredCall) {
      add(node.callee.start, name + '.awaited(')
      add(node.callee.end, ')')
    } else if (operation) {
      const construct = node.type === 'NewExpression'
      const fn = target ?? node.callee
      add(fn.start, (construct ? '(' : '') + name + (derived ? '.derived(' : '('))
      add(fn.end, construct ? '))' : ')')
    }
    add(node.end, loaderResult ? ').value' : ')', true)
  }
  if (!edits.size && !delayed.length) return
  for (const { node, callable, active, start, deferred } of frames.values()) {
    if (!node.async && callable && active && !deferred) insert(start, 'async ')
  }
  function render(start, end, changes) {
    const pieces = []
    let cursor = start
    for (const [index, value] of [...changes].sort(([a], [b]) => a - b)) {
      // 新括号不能与上一条依赖自动分号插入的语句拼成一次函数调用。
      pieces.push(source.slice(cursor, index))
      if (statements.has(index) && value.startsWith('(')) pieces.push(';')
      // 压缩源码可以紧跟关键字写括号。插入标识符时须保留 return、void、await 等的词法边界。
      if (index > start && /[\w$]/.test(source[index - 1]) && /^[a-zA-Z_$]/.test(value)) pieces.push(' ')
      pieces.push(value)
      cursor = index
    }
    pieces.push(source.slice(cursor, end))
    return pieces.join('')
  }
  // 嵌套回调只在最近的可等待副本中登记，避免内层副本同时复制进外层的两条路径。
  // 原函数仍保留本来就能等待的嵌套函数。声明与原函数一起提升，放在指令序言之后。
  for (const { node, parent, deferred, enclosing, awaitResult, loaders } of [...frames.values()].reverse()) {
    if (!deferred?.size) continue
    let outer = enclosing
    while (outer && !outer.deferred) outer = outer.enclosing
    const register = (index, text, before) => insert(index, text, before, outer?.deferred)
    for (const [index, text] of edits) {
      if (index > node.start && index < node.end) insert(index, text, false, deferred)
    }
    const body = render(node.start, node.end, deferred)
    const prefix = awaitResult && !node.async ? 'async ' : ''
    if (loaders) {
      register(node.start, name + '.immediate(' + JSON.stringify(loaders) + ',' + !node.async + ',')
      register(node.end, ',' + prefix + body + ')')
    } else if (node.type === 'FunctionDeclaration') {
      const first = (parent.body ?? program.body).find(statement => !statement.directive)
      // 声明的名称来自外层绑定。副本若改成同名函数表达式，自引用就会指向副本本身。
      const copy = body.slice(0, node.id.start - node.start) + body.slice(node.id.end - node.start)
      register(first.start, ';' + name + '.callback("",' + node.id.name + ',' + prefix + copy + ');', true)
    } else if (parent.type === 'Property' && parent.method) {
      const key = JSON.stringify(String(property(parent)))
      register(node.start, ':' + name + '.callback(' + key + ',{' + key)
      register(node.end, '}[' + key + '],' + prefix + 'function' + body + ')')
    } else {
      const inferred = parent.type === 'VariableDeclarator' ? parent.id.name :
        parent.type === 'Property' ? property(parent) : parent.type === 'AssignmentExpression' ? parent.left.name : ''
      register(node.start, name + '.callback(' + JSON.stringify(inferred ?? '') + ',')
      register(node.end, ',' + prefix + body + ')')
    }
  }
  const exposed = new Set()
  for (const [key, value] of exported) {
    const frame = kind(value)
    if (frame?.node && frame.callable && frame.active && !frame.node.async) exposed.add(key)
  }
  return { source: render(0, source.length, edits), name, suspends: root.active, exposed }
}
