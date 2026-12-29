import assert from 'node:assert/strict'
import test from 'node:test'
import { NodeReferenceAdapter } from '../node.mjs'
import { processModeCases } from '../process-modes.mjs'
import { executeSuite, streamIteratorEnabled, validateCases } from '../protocol.mjs'
import { mergeReflection, reflectionCases } from '../reflect.mjs'
import { reviewCases } from '../review-cases.mjs'

const review = reviewCases()
const processModes = processModeCases()
const cases = [...review, ...processModes]
const kinds = new Set(['call', 'constructor', 'event', 'getter', 'setter', 'value', 'error', 'warning', 'borrowed'])
const owner = path => path.split(/\.|\[/, 1)[0]
const iterator = '.prototype[Symbol.for("Stream.toAsyncStreamable")]'
let reflection

async function nodeDescriptors() {
  if (!reflection) {
    const modules = new Set(cases.flatMap(item => item.modules))
    modules.delete('global')
    const probes = reflectionCases([...modules])
    reflection = executeSuite(new NodeReferenceAdapter(), probes).then(mergeReflection)
  }
  const reference = await reflection
  assert.deepEqual(reference.errors, [])
  return reference.apis
}

// 用例由多个工厂生成。空声明、同名覆盖、缺少所属模块和未核实的分支都不能进入报告。
test('reviewDeclarationsAreComplete', () => {
  assert.ok(review.length && processModes.length)
  validateCases(cases)
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  for (const item of cases) {
    const { id, apis, modules, verifiedApis, verificationTypes, verifiedBranches } = item
    assert.ok(verifiedApis?.length, id)
    assert.equal(new Set(verifiedApis).size, verifiedApis.length, id)
    assert.deepEqual(new Set(verifiedApis), new Set(Object.keys(verificationTypes)), id)
    assert.deepEqual(new Set(verifiedApis.map(owner)), new Set(modules), id)
    const linked = new Set(apis)
    for (const path of verifiedApis) {
      assert.ok(linked.has(path), id + ' 未关联 ' + path)
      assert.ok(kinds.has(verificationTypes[path]), id + ' 证据类型无效 ' + path)
    }
    for (const [path, branch] of Object.entries(verifiedBranches ?? {})) {
      assert.ok(verifiedApis.includes(path), id + ' 分支未声明 ' + path)
      assert.ok(typeof branch === 'string' && branch.trim(), id + ' 空分支 ' + path)
    }
    // 与原生入口采用相同的函数体语法，仅编译，不执行授权、网络或身份操作。
    assert.doesNotThrow(() => new AsyncFunction('require', '__filename', '__dirname', item.source), id)
  }
})

// 只读取锁定版 Node 本身的导出描述符。原型继承和 Symbol 属性按完整路径检查，不能借同模块的其他成员过关。
test('reviewPathsMatchNodeDescriptors', async () => {
  const apis = await nodeDescriptors()
  for (const item of cases) {
    for (const [path, type] of Object.entries(item.verificationTypes)) {
      const field = apis[path]
      const message = item.id + ' ' + path + ' (' + type + ')'
      assert.ok(field, message)
      assert.equal(field.module, owner(path), message)
      if (type === 'getter') assert.equal(field.getter, true, message)
      // 例如 process.debugPort 在原生端公开为可写数据属性，赋值也属于写操作。
      if (type === 'setter') assert.ok(field.setter || field.writable, message)
      if (type === 'constructor' || type === 'call') {
        assert.ok(field.kind === 'function' || field.getter, message)
      }
      if (Object.hasOwn(field, 'constant')) assert.equal(type, 'value', message)
    }
  }
})

// 预期错误的脚本应包含对应成员和接收者，不能只凭同模块中别的异常登记。实际结果仍由双端运行判定。
test('reviewErrorsIdentifyTheirOwnOperation', () => {
  for (const item of cases) {
    const tokens = new Set(item.source.split(/[^\w$]+/))
    for (const [path, type] of Object.entries(item.verificationTypes)) {
      if (type !== 'error' && type !== 'warning') continue
      const message = item.id + ' ' + path
      const receiver = path.match(/\.(\w+)\.prototype(?:\.|\[)/)?.[1]
      if (receiver) assert.ok(tokens.has(receiver) || tokens.has('create' + receiver), message)
      if (path.endsWith(iterator)) continue
      const member = path.split('.').at(-1)
      assert.ok(tokens.has(member), message)
      if (type === 'warning') assert.ok(tokens.has('warning'), message)
      else if (member === 'pipe') assert.ok(tokens.has('ERR_STREAM_CANNOT_PIPE'), message)
      else assert.match(item.source, /\.(?:throws|rejects)\s*\(|\bcatch\s*\(/, message)
    }
  }
})

// 同一迭代协议的实验成功与默认拒绝必须在同一公开接收者上成对出现。
test('reviewStreamIteratorRequiresMatchingReceivers', async () => {
  const apis = await nodeDescriptors()
  const paths = new Set(Object.keys(apis).filter(path => path.endsWith(iterator)))
  const enabled = new Set()
  const disabled = new Set()
  for (const item of cases) {
    for (const [path, type] of Object.entries(item.verificationTypes)) {
      if (!path.endsWith(iterator)) continue
      const message = item.id + ' ' + path
      assert.ok(item.source.includes('Stream.toAsyncStreamable'), message)
      if (streamIteratorEnabled(item)) {
        assert.equal(type, 'call', message)
        assert.match(item.source, /for await\s*\(|\.next\s*\(/, message)
        enabled.add(path)
      } else {
        assert.equal(type, 'error', message)
        assert.match(item.source, /ERR_STREAM_ITER_MISSING_FLAG/, message)
        disabled.add(path)
      }
    }
  }
  assert.ok(paths.size)
  assert.deepEqual(enabled, paths)
  assert.deepEqual(disabled, paths)
})

// 发行字段、警告行为和身份设置仅在声明的会话条件成立时记录为对应分支。
test('processModeEvidenceKeepsExplicitConditions', () => {
  const identity = new Set(['setuid', 'seteuid', 'setgid', 'setegid'])
  for (const item of processModes) {
    for (const [path, type] of Object.entries(item.verificationTypes)) {
      if (path.startsWith('node:process.release.')) {
        assert.equal(item.mode, 'node-release-metadata', item.id)
        assert.equal(type, 'value', path)
      }
      if (path === 'node:process.noProcessWarnings') {
        assert.ok(item.mode === 'no-warnings' || item.mode === 'script-command' && item.source.includes('--no-warnings'), item.id)
        assert.equal(type, 'value', path)
      }
      if (owner(path) === 'node:process' && identity.has(path.split('.').at(-1)) && type === 'call') {
        assert.equal(item.mode, 'app-current-identity', item.id)
        assert.equal(item.verifiedBranches?.[path], 'same-identity', path)
        assert.ok(item.measurement?.android && item.measurement?.node, item.id)
      }
    }
  }
})
