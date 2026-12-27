import assert from 'node:assert/strict'
import test from 'node:test'
import { declarationReport } from '../declarations.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'

const method = { kind: 'function', sources: ['@types/node/buffer.d.ts'] }
const descriptor = { reference: { kind: 'function', inherited: false }, target: { kind: 'function' }, status: 'PASS' }
function verified(path) {
  return {
    id: 'sample/' + path, category: 'behavior', status: 'PASS',
    reference: { status: 'pass' }, target: { status: 'pass' },
    apis: [path], verifiedApis: [path], verificationTypes: { [path]: 'call' },
  }
}

// 原生工厂返回普通 Buffer，仅为参考快照中确认存在的自有方法提供交叉位置。
test('slowBufferHeadingsUseTheActualBufferReceiver', async () => {
  const [result] = await executeSuite(new NodeReferenceAdapter(), [{
    id: 'check/slow-buffer-receiver', filename: 'receiver.cjs',
    source: `
      const { SlowBuffer, Buffer } = require('node:buffer')
      const value = new SlowBuffer(0)
      return [
        Object.getPrototypeOf(value) === Buffer.prototype, value instanceof SlowBuffer,
        Object.hasOwn(Buffer.prototype, 'copy'), Object.hasOwn(SlowBuffer.prototype, 'copy'),
        value.copy(Buffer.alloc(0)),
      ]
    `,
  }])
  assert.equal(result.status, 'pass', result.error?.message)
  assert.deepEqual(JSON.parse(result.value), [true, false, true, false, 0])
  const title = 'node:buffer.SlowBuffer.prototype.copy'
  const target = 'node:buffer.Buffer.prototype.copy'
  const sources = { apis: { [title]: method } }
  const run = apis => declarationReport({ metadata: {}, apis, tests: [verified(target)] }, sources).rows[0]
  const row = run({ [target]: descriptor })
  assert.equal(row.crossPath.id, target)
  assert.equal(row.crossPath.outcome, 'operation')
  assert.equal(row.outcome, 'pending')
  assert.equal(run({}).crossPath, null)
  assert.equal(run({ [target]: { reference: { kind: 'function', inherited: true } } }).crossPath, null)
  assert.equal(run({ [target]: descriptor, [title]: descriptor }).crossPath, null)
})

// 重复标题与错误接收者只用于定位。其它实例方法不因同名而复制操作证据。
test('readableAndAsyncHookHeadingsAreCrossReferences', () => {
  const aliases = {
    'node:stream.push': 'node:stream.Readable.prototype.push',
    'node:stream.read': 'node:stream.Readable.prototype.read',
    'node:async_hooks.AsyncHook.prototype.asyncWrapProviders': 'node:async_hooks.asyncWrapProviders',
    'node:async_hooks.AsyncHook.prototype.executionAsyncId': 'node:async_hooks.executionAsyncId',
    'node:async_hooks.AsyncHook.prototype.executionAsyncResource': 'node:async_hooks.executionAsyncResource',
    'node:async_hooks.AsyncHook.prototype.triggerAsyncId': 'node:async_hooks.triggerAsyncId',
  }
  for (const [title, target] of Object.entries(aliases)) {
    const entry = verified(target)
    if (target.endsWith('.asyncWrapProviders')) entry.verificationTypes[target] = 'value'
    const report = declarationReport({ metadata: {}, apis: {}, tests: [entry] }, { apis: { [title]: method } })
    const [row] = report.rows
    assert.equal(row.crossPath.id, target)
    assert.equal(row.crossPath.outcome, target.endsWith('.asyncWrapProviders') ? 'value' : 'operation')
    assert.equal(row.outcome, 'pending')
  }
})

// 只有带引号的环境模块、来源和类型都能对应时，才排除全局运行时字段的误判。
test('ambientModulesRequireAnExactImportTypeAndSource', () => {
  const item = { kind: 'property', sources: ['@types/node/fs.d.ts'], type: 'typeof import("fs")' }
  function lookup(path, declaration, modules = { 'node:fs': {} }) {
    const sources = { modules, apis: { [path]: declaration } }
    return declarationReport({ metadata: {}, apis: {}, tests: [] }, sources).rows[0]
  }
  const id = 'global."fs"'
  const row = lookup(id, item)
  assert.equal(row.category, 'ambientModule')
  assert.equal(row.outcome, 'ambientModule')
  assert.match(row.role.route, /node:fs/)
  assert.equal(lookup('global."node:fs"', { ...item, type: 'typeof import("node:fs")' }).category, 'ambientModule')
  assert.equal(lookup('global.fs', item).category, 'typeDeclaration')
  assert.equal(lookup(id, item, {}).category, 'typeDeclaration')
  assert.equal(lookup(id, { ...item, type: 'string' }).category, 'typeDeclaration')
  assert.equal(lookup(id, { ...item, sources: ['doc/api/globals.md'] }).category, 'unresolved')
})
