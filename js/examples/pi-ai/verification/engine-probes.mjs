import { GLOBAL_EXPECT, getState } from '@vitest/expect'

// 仅用于官方测试中的 V8 探针。允许测试文件注册其余独立用例，不伪造回收结果、堆大小或新 realm。
function unavailable(feature) {
  throw Object.assign(Error('Unavailable engine probe ' + feature), { code: 'ERR_UNAVAILABLE_ENGINE_PROBE', feature })
}

export function setFlagsFromString(flag) {
  if (flag !== '--expose-gc') unavailable('node:v8 flags')
}

export function runInNewContext(source) {
  if (source === 'gc') {
    if (getState(globalThis[GLOBAL_EXPECT])?.currentTestName) unavailable('node:v8 gc')
    return () => unavailable('node:v8 gc')
  }
  unavailable('node:vm realm')
}

export function getHeapStatistics() {
  unavailable('node:v8 heap')
}

export class GCProfiler {
  constructor() {
    unavailable('node:v8 GCProfiler')
  }
}
