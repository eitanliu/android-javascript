import { webStorageFlag } from './protocol.mjs'

const id = 'integration/web-storage-persistent'
export const localStorageFileFlag = '--localstorage-file=local-storage.db'

// 每阶段单独创建运行环境，仅跨阶段复用本用例的 localStorage 位置。
export function localStorageStages(test) {
  if (test.mode !== 'web-storage') return null
  if (test.id !== id || test.flags?.length !== 2 || !test.flags.includes(webStorageFlag) ||
      !test.flags.includes(localStorageFileFlag)) {
    throw Error('Invalid persistent Web Storage case')
  }
  return ['0', '1', '2', '3'].map(stage => ({ ...test, args: [stage] }))
}

function persistentStorage(require) {
  const assert = require('node:assert/strict')
  const stage = process.argv[2]
  const local = globalThis.localStorage
  const session = globalThis.sessionStorage
  assert.ok(local instanceof Storage && session instanceof Storage)
  assert.equal(local, globalThis.localStorage)
  assert.notEqual(local, session)
  assert.equal(session.length, 0)
  assert.equal(session.getItem('A\0B'), null)
  session.setItem('A\0B', 'session-' + stage)

  // 依次覆盖空字符串、NUL、非 BMP、孤立代理码元、组合与预组合字符。顺序按锁定版的小端 UTF-16 键排列。
  const original = [
    ['', ''], ['\0', 'nul'], ['𐐀', '𐐟'], ['中\ud800\0', '\udfff'], ['A\0B', '👑\0é'],
    ['e\u0301', 'NFD'], ['other', 'remove'], ['é', 'NFC'],
  ]
  const changed = [
    ['', ''], ['𐐀', '𐐟'], ['中\ud800\0', '\udfff'], ['A\0B', 'x'],
    ['e\u0301', 'NFD'], ['tail', 'a\0'], ['é', 'NFC'],
  ]
  function check(entries) {
    const keys = entries.map(([key]) => key)
    assert.equal(local.length, entries.length)
    assert.deepEqual(Object.keys(local), keys)
    assert.deepEqual(keys.map((_, index) => local.key(index)), keys)
    assert.equal(local.key(keys.length), null)
    for (const [key, value] of entries) {
      assert.equal(local.getItem(key), value)
      assert.equal(local[key], value)
    }
    assert.equal(session.getItem('A\0B'), 'session-' + stage)
    assert.equal(session.length, 1)
  }
  switch (stage) {
    case '0':
      check([])
      for (const [key, value] of original.toReversed()) assert.equal(local.setItem(key, value), undefined)
      check(original)
      break
    case '1':
      check(original)
      assert.equal(local.setItem('A\0B', 'x'), undefined)
      assert.equal(local.removeItem('\0'), undefined)
      assert.equal(delete local.other, true)
      local.tail = 'a\0'
      check(changed)
      break
    case '2':
      check(changed)
      assert.equal(local.getItem('\0'), null)
      assert.equal(local.getItem('other'), null)
      assert.equal(local.clear(), undefined)
      check([])
      break
    case '3':
      check([])
      for (const [key] of [...original, ...changed]) assert.equal(local.getItem(key), null)
      break
    default:
      assert.fail('Unexpected Web Storage stage')
  }
  return 'ok'
}

export function localStorageCases() {
  const sourceVerificationTypes = {
    'global.localStorage': 'getter', 'global.sessionStorage': 'getter',
    'global.Storage.prototype.length': 'getter', 'global.Storage.prototype.key': 'call',
    'global.Storage.prototype.setItem': 'call', 'global.Storage.prototype.getItem': 'call',
    'global.Storage.prototype.removeItem': 'call', 'global.Storage.prototype.clear': 'call',
  }
  return [{
    id, filename: id + '.cjs', mode: 'web-storage', category: 'integration', modules: ['global'],
    flags: [webStorageFlag, localStorageFileFlag], apis: Object.keys(sourceVerificationTypes), sourceVerificationTypes,
    source: 'return (' + persistentStorage.toString() + ')(require)',
  }]
}
