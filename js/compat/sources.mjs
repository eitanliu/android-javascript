import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { ScriptTarget } from 'typescript/ast'
import { API, ModuleKind, SignatureKind, SymbolFlags, TypeFormatFlags } from 'typescript/sync'

// 源码包的摘要取自对应版本的官方 SHASUMS256.txt。文档、解压后的文件和类型声明单独校验。
export const referenceVersion = 'v24.24.0'
const directoryName = 'node-' + referenceVersion
const archive = directoryName + '.tar.xz'
const hashes = {
  archive: '8ee4652b61182ed3770d20d2d2e3ac9cdab571328ebd3f0289359ae2392fbbdd',
  docs: '3663a4e48209006272f7e8af5b7deca0f2a546acfe2376dd8be11ec1b036b344',
  source: '7f7a8a26292f32ba0cc7761c7c154cf06232e024a11b0668d05a0519fd0c8150',
  types: '577448af0dc9aa1c03b684b9bc74aace1b90293558c7d622fe1ae12f254ec113',
}
const dependencies = JSON.parse(readFileSync(new URL('package.json', import.meta.url))).devDependencies

function check(name, actual, expected) {
  if (actual !== expected) throw Error(name + ' mismatch. Expected ' + expected + ', got ' + actual)
}

function treeDigest(directory) {
  const names = readdirSync(directory, { recursive: true, withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory() || entry.name === '.DS_Store') return []
    if (!entry.isFile()) throw Error('Unexpected entry ' + entry.name)
    return [relative(directory, join(entry.parentPath, entry.name)).split(sep).join('/')]
  }).sort()
  const hash = createHash('sha256')
  for (const name of names) {
    const data = readFileSync(join(directory, name))
    hash.update(name + '\0' + data.byteLength + '\0').update(data)
  }
  return hash.digest('hex')
}

async function verifyFile(file, digest) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  check(file, hash.digest('hex'), digest)
}

// 下载和解压都先写入同一文件系统的临时目录。失败或取消不会覆盖用户已有的源码目录。
async function cacheFile(directory, name, url, digest, { offline, signal }) {
  const file = join(directory, name)
  if (existsSync(file) && (offline || digest)) {
    if (digest) await verifyFile(file, digest)
    return file
  }
  if (offline) throw Error('Missing offline resource ' + file)
  const temp = await mkdtemp(join(directory, '.download-'))
  try {
    const response = await fetch(url, { signal })
    if (!response.ok) {
      await response.body?.cancel()
      throw Error(url + ' returned HTTP ' + response.status)
    }
    const pending = join(temp, name)
    await pipeline(response.body, createWriteStream(pending), { signal })
    if (digest) await verifyFile(pending, digest)
    else parseIndex(JSON.parse(await readFile(pending, 'utf8')))
    await rename(pending, file)
    return file
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

function parseIndex(releases) {
  const major = referenceVersion.split('.')[0]
  const matches = releases.filter(entry => entry.lts && entry.version.startsWith(major + '.'))
  if (!matches.length || !matches.some(entry => entry.version === referenceVersion)) {
    throw Error('Node release index does not include ' + referenceVersion + ' LTS')
  }
  return matches.map(entry => entry.version).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0]
}

/** 固定来源只用于开发和 CI。离线时读取本地缓存，版本检查仅提示同一 LTS 主版本的更新。 */
export async function syncSources(directory, { offline = false, checkLatest = false, signal } = {}) {
  const cache = resolve(directory)
  const sourceDir = join(cache, directoryName)
  const typesDir = join(import.meta.dirname, 'node_modules/@types/node')
  const typesVersion = JSON.parse(await readFile(join(typesDir, 'package.json'), 'utf8')).version
  const typescriptVersion = JSON.parse(await readFile(new URL('node_modules/typescript/package.json', import.meta.url))).version
  check('@types/node', typesVersion, dependencies['@types/node'])
  check('typescript', typescriptVersion, dependencies.typescript)
  check('@types/node files', treeDigest(typesDir), hashes.types)
  signal?.throwIfAborted()
  await mkdir(cache, { recursive: true })
  const options = { offline, signal }
  const docsUrl = 'https://nodejs.org/docs/' + referenceVersion + '/api/all.json'
  const archiveUrl = 'https://nodejs.org/dist/' + referenceVersion + '/' + archive
  const docsPath = await cacheFile(cache, 'all.json', docsUrl, hashes.docs, options)
  if (existsSync(sourceDir)) {
    check(sourceDir, treeDigest(sourceDir), hashes.source)
  } else {
    const tarball = await cacheFile(cache, archive, archiveUrl, hashes.archive, options)
    const temp = await mkdtemp(join(cache, '.extract-'))
    try {
      const entries = ['test', 'lib', 'doc/api', 'LICENSE', 'tools/test.py'].map(path => directoryName + '/' + path)
      await promisify(execFile)('tar', ['-xf', tarball, '-C', temp, ...entries], { signal })
      const pending = join(temp, directoryName)
      check(directoryName, treeDigest(pending), hashes.source)
      await rename(pending, sourceDir)
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
  const resources = {
    version: referenceVersion, typesVersion, typescriptVersion, sourceDir, docsPath, typesDir,
    docsUrl, archiveUrl, hashes: { ...hashes },
  }
  if (checkLatest) {
    const index = await cacheFile(cache, 'index.json', 'https://nodejs.org/dist/index.json', null, options)
    resources.latest = parseIndex(JSON.parse(await readFile(index, 'utf8')))
    resources.updateAvailable = resources.latest !== referenceVersion
  }
  return resources
}

function entry(table, id, kind) {
  return table[id] ??= { kind, stability: null, sources: [], signatures: [], syntax: [], added: [] }
}

function append(list, values) {
  for (const value of values) if (value && !list.includes(value)) list.push(value)
}

function memberId(owner, name) {
  return owner + (name.startsWith('[') ? '' : '.') + name
}

function declarations(symbol) {
  return symbol.declarations.map(item => item.path.replaceAll('\\', '/').split('/node_modules/').at(-1))
    .filter(file => file.startsWith('@types/node/'))
}

function publicMember(symbol) {
  if (!symbol.name.startsWith('_')) return symbol.name
  if (!symbol.name.startsWith('__@')) return
  const key = symbol.declarations[0]?.resolve()?.name?.getText()
  if (/^\[Symbol\.\w+\]$/.test(key)) return key
}

// 通过编译器的值空间排除纯类型接口，跟随 export =、重导出和合并声明。
// 类型中的实例成员只是候选路径，是否为真实的原型属性需由运行时探测决定。
function extractTypes(apis, modules, program, index, docs, events) {
  const checker = program.getProject().checker
  const details = new Map()
  function describe(type) {
    if (details.has(type.id)) return details.get(type.id)
    const calls = checker.getSignaturesOfType(type, SignatureKind.Call)
    const constructors = checker.getSignaturesOfType(type, SignatureKind.Construct)
    const signatures = [...calls, ...constructors].map(signature =>
      checker.signatureToString(signature, undefined, TypeFormatFlags.NoTruncation))
    const kind = constructors.length ? 'class' : calls.length ? 'function' : 'property'
    const value = {
      kind, signatures,
      instance: constructors.length ? checker.getReturnTypeOfSignature(constructors[0]) : undefined,
      type: signatures.length ? undefined : checker.typeToString(type),
    }
    details.set(type.id, value)
    return value
  }

  function properties(prefix, type, expand) {
    const symbols = checker.getPropertiesOfType(type).filter(symbol =>
      symbol.name !== 'prototype' && declarations(symbol).length && publicMember(symbol))
    if (!symbols.length) return
    const types = checker.getTypeOfSymbol(symbols)
    for (const [i, symbol] of symbols.entries()) {
      const id = memberId(prefix, publicMember(symbol))
      const info = describe(types[i])
      const api = entry(apis, id, info.kind)
      append(api.sources, declarations(symbol))
      append(api.signatures, info.signatures)
      if (info.type) api.type = info.type
      if (!expand) continue
      // 包含静态工厂、命名空间和函数属性。普通返回对象不扩大为可导出 API。
      if (info.signatures.length || info.type.startsWith('typeof ') ||
          ['constants', 'posix', 'win32', 'scheduler', 'report', 'finalization', 'versions', 'release'].includes(symbol.name)) {
        properties(id, types[i], false)
      }
      if (info.instance) properties(id + '.prototype', info.instance, false)
    }
  }

  const interfaces = new Map()
  for (const symbol of checker.getAmbientModules()) {
    const id = symbol.name.slice(1, -1)
    if (!id.startsWith('node:')) continue
    const alias = symbol.getExports().get('export=')
    const type = checker.getTypeOfSymbol(alias ? checker.getAliasedSymbol(alias) : symbol)
    const info = describe(type)
    const api = entry(modules, id, info.kind === 'property' ? 'module' : info.kind)
    append(api.sources, declarations(symbol))
    append(api.signatures, info.signatures)
    properties(id, type, true)
    if (info.instance) properties(id + '.prototype', info.instance, false)
    for (const item of checker.getExportsOfModule(symbol)) {
      if (item.flags & SymbolFlags.Interface) interfaces.set(memberId(id, item.name), item)
    }
  }
  const globals = checker.getSymbolsInScope(program.getSourceFile(index), SymbolFlags.Value)
  for (const symbol of globals) {
    if (['__dirname', '__filename', 'exports', 'module', 'require'].includes(symbol.name)) continue
    const files = declarations(symbol)
    if (!files.length) continue
    const id = memberId('global', symbol.name)
    const type = checker.getTypeOfSymbol(symbol)
    const info = describe(type)
    const api = entry(apis, id, info.kind)
    append(api.sources, files)
    append(api.signatures, info.signatures)
    if (info.type) api.type = info.type
    if (info.instance) {
      properties(id, type, false)
      properties(id + '.prototype', info.instance, false)
    }
  }
  extractDocs(docs, modules, apis, events)
  // FileHandle 等实例通过工厂交付，声明文件只导出接口。仅补充文档确有此类的成员。
  for (const [id, item] of interfaces) {
    if (apis[id]?.kind !== 'class' || apis[id].signatures.length) continue
    append(apis[id].sources, declarations(item))
    properties(id + '.prototype', checker.getDeclaredTypeOfSymbol(item), false)
  }
}

// 文档标题会随版本变化，使用 doc/api 文件名和 JSON 中的层级定位。子路径同时保留直接导入和对象成员形式。
const chapters = {
  async_context: 'async_hooks', environment_variables: 'process', permissions: 'process',
  'single-executable-applications': 'sea', stream_iter: 'stream/iter',
  tracing: 'trace_events', webstreams: 'stream/web', webcrypto: 'crypto',
}
const owners = {
  fsPromises: 'node:fs/promises', dnsPromises: 'node:dns/promises',
  readlinePromises: 'node:readline/promises', timersPromises: 'node:timers/promises',
  streamConsumers: 'node:stream/consumers',
}

function stabilityOf(item, parent) {
  if (item.stability != null) return item.stability
  const match = item.desc?.match(/^(?:<!--.*?-->\s*)?<blockquote>\s*<p>Stability:\s*(\d+)/)
  return match ? Number(match[1]) : parent
}

function document(record, item, file, stability, syntax) {
  record.stability = stabilityOf(item, stability)
  append(record.sources, [file])
  append(record.added, [item.meta?.added ?? item.introduced_in].flat())
  append(record.syntax, [syntax])
}

function extractDocs(docs, modules, apis, events) {
  function visit(section, owner, file, stability, classId) {
    const level = stabilityOf(section, stability)
    for (const part of [...section.modules ?? [], ...section.miscs ?? []]) {
      let scope = owner
      if (part.name === 'buffer_constants') scope = 'node:buffer.constants'
      if (part.name.endsWith('promises_api') && modules[owner + '/promises']) scope = owner + '/promises'
      if (owner === 'node:events' && part.name.includes('eventtarget')) scope = 'global'
      if (scope !== owner && modules[scope]) document(modules[scope], part, file, level)
      visit(part, scope, file, level, classId)
    }
    for (const type of section.classes ?? []) {
      const [prefix] = type.name.split('.')
      const key = type.name.split('.').at(-1)
      const id = memberId(Object.hasOwn(owners, prefix) ? owners[prefix] : owner, key)
      const info = entry(apis, id, 'class')
      document(info, type, file, level)
      visit(type, owner, file, level, id)
    }
    for (const event of section.events ?? []) {
      if (!event.textRaw.startsWith('Event:')) continue
      const info = entry(events, (classId ?? owner) + '.event.' + event.name, 'event')
      document(info, event, file, level, event.textRaw)
    }
    for (const group of ['methods', 'classMethods', 'properties', 'ctors']) {
      for (const field of section[group] ?? []) {
        // all.json 中许多属性的 name 为 "Type"，实际名称在反引号标题中。
        const syntax = field.textRaw.match(/\x60([^\x60]+)\x60/)?.[1]
        if (!syntax) continue
        const path = syntax.replace(/^new /, '').split('(')[0]
        const parts = path.split('.')
        const last = path.match(/\[Symbol\.\w+\]$/)?.[0] ?? parts.at(-1)
        if (!/^(?:[A-Za-z_$][\w$]*|\[Symbol\.\w+\])$/.test(last)) continue
        if (owner === 'global' && ['require', 'module', 'exports', '__dirname', '__filename'].includes(last)) continue
        const kind = group === 'properties' ? 'property' : group === 'ctors' || syntax.startsWith('new ') ? 'class' : 'function'
        let id
        if (classId) {
          const direct = memberId(classId, last)
          const instance = memberId(classId + '.prototype', last)
          const isStatic = group === 'classMethods' || parts[0] === classId.split('.').at(-1) ||
            (Object.hasOwn(apis, direct) && !Object.hasOwn(apis, instance))
          id = kind === 'class' ? classId : isStatic ? direct : instance
        } else {
          const prefix = parts[0]
          if (Object.hasOwn(owners, prefix)) id = memberId(owners[prefix], parts.slice(1).join('.'))
          else if (path.startsWith(owner.slice(5) + '.')) id = 'node:' + path
          else if (modules[owner] && path === owner.slice(5)) id = owner
          else id = memberId(owner, last)
        }
        const info = modules[id] ?? entry(apis, id, kind)
        document(info, field, file, level, kind === 'property' ? undefined : syntax)
        visit(field, id, file, level)
      }
    }
  }
  for (const root of [...docs.modules, ...docs.globals, ...docs.miscs]) {
    const chapter = root.source.slice('doc/api/'.length, -3)
    const name = Object.hasOwn(chapters, chapter) ? chapters[chapter] : chapter
    const id = name === 'globals' ? 'global' : 'node:' + name
    if (id !== 'global') {
      if (!modules[id] && !Object.hasOwn(chapters, chapter)) continue
      const record = entry(modules, id, 'module')
      if (name === chapter || !modules[id].sources.some(file => file.startsWith('doc/'))) {
        document(record, root, root.source, null)
      }
    }
    visit(root, id, root.source, null)
  }

  // 共享同一文档的多种导入方式仍保留各自的 TS 重载，避免把某个入口添加到另一入口的导出名单。
  for (const [id, target] of Object.entries(apis)) {
    if (target.sources.some(file => file.startsWith('doc/api/'))) continue
    const alias = id
      .replace(/^node:(fs|dns|readline|timers)\.promises\./, 'node:$1/promises.')
      .replace(/^node:util\/types\./, 'node:util.types.')
      .replace(/^node:path[./](?:posix|win32)\./, 'node:path.')
    const record = apis[alias]
    if (!record || alias === id) continue
    target.stability = record.stability
    append(target.sources, record.sources.filter(file => file.startsWith('doc/api/')))
    append(target.syntax, record.syntax)
    append(target.added, record.added)
  }
}

/** 只提取参考定义，实际导出、属性描述符和行为结果由各平台独立采集。 */
export async function extractSources(resources) {
  const modules = Object.create(null)
  const apis = Object.create(null)
  const events = Object.create(null)
  const docs = JSON.parse(await readFile(resources.docsPath, 'utf8'))
  const compiler = new API()
  try {
    const index = join(resources.typesDir, 'index.d.ts')
    const program = compiler.createProgram([index], {
      types: [], lib: ['lib.esnext.d.ts'], target: ScriptTarget.ESNext,
      module: ModuleKind.NodeNext, strict: true, skipLibCheck: true,
    })
    try {
      extractTypes(apis, modules, program, index, docs, events)
    } finally {
      program.dispose()
    }
  } finally {
    compiler.close()
  }
  return { modules, apis, events }
}
