import { inspectorEventFlags, inspectorResourceFlag, streamIteratorFlag } from './protocol.mjs'

// 只关联具体用例实际调用的成员。开启实验选项后取得方法描述符，不足以证明方法已调用。
const file = 'node:fs/promises.FileHandle.prototype.'
const inspectorModules = ['node:inspector', 'node:inspector/promises']
const snapshot = 'node:v8.startupSnapshot.'
const storageActions = [
  'registerStorage', 'domStorageItemAdded', 'domStorageItemUpdated', 'domStorageItemRemoved', 'domStorageItemsCleared',
]
const networkActions = [
  'dataReceived', 'dataSent', 'loadingFailed', 'loadingFinished', 'requestWillBeSent', 'responseReceived',
  'webSocketCreated', 'webSocketHandshakeResponseReceived', 'webSocketClosed',
]

export function memberCondition(id) {
  if (id.startsWith(file) && ['pull', 'pullSync', 'writer'].includes(id.slice(file.length))) return streamIteratorFlag
  if (protocolCalls[id]) return id.includes('.Network.') ? inspectorEventFlags[0] : inspectorEventFlags[1]
  if (resourceCalls[id]) return inspectorResourceFlag
}

const methods = (prefix, names) => Object.fromEntries(names.map(name => [prefix + name, 'call']))
// 两份集成契约分别遍历回调与 Promise 入口，独立建立会话、调用域方法并核对通知或资源回读。
const protocolCalls = Object.create(null)
const resourceCalls = Object.create(null)
for (const module of inspectorModules) {
  Object.assign(protocolCalls, methods(module + '.Network.', networkActions), methods(module + '.DOMStorage.', storageActions))
  resourceCalls[module + '.NetworkResources.put'] = 'call'
}
const samples = new Map([
  ['integration/parity-inspector-protocol', protocolCalls],
  ['integration/parity-inspector-network-resource', resourceCalls],
  ['behavior/parity-v8-runtime', {
    [snapshot + 'isBuildingSnapshot']: 'call',
    [snapshot + 'addDeserializeCallback']: 'error',
    [snapshot + 'addSerializeCallback']: 'error',
    [snapshot + 'setDeserializeMainFunction']: 'error',
  }],
  ['behavior/iter-file-sync-memory', methods(file, ['pullSync', 'writer'])],
])
for (const mode of ['memory', 'files']) {
  samples.set('behavior/iter-file-consumers-' + mode, methods(file, ['pullSync']))
  samples.set('behavior/iter-file-async-' + mode, methods(file, ['pull', 'writer']))
}

export function includeMemberEvidence(test) {
  const members = samples.get(test.id)
  if (!members) return test
  return {
    ...test,
    apis: [...test.apis, ...Object.keys(members)],
    sourceVerificationTypes: { ...members },
  }
}

const hooks = ['createHook', 'onInit', 'onBefore', 'onAfter', 'onSettled']
export const promiseHookPaths = hooks.map(key => 'node:v8.promiseHooks.' + key)

export function memberDestination(id) {
  if (id.startsWith('node:inspector.') && storageActions.includes(id.slice('node:inspector.'.length))) {
    return 'node:inspector.DOMStorage.' + id.slice('node:inspector.'.length)
  }
  if (id.startsWith('node:v8.') && hooks.includes(id.slice('node:v8.'.length))) {
    return 'node:v8.promiseHooks.' + id.slice('node:v8.'.length)
  }
}
