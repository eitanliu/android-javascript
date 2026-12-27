// 这里只记载公开返回路径与执行条件，不加载被测模块，也不把工厂的状态当成句柄的行为证据。
const handles = new Map()
for (const [type, factory, dispose] of [
  ['SyncCPUProfileHandle', 'node:v8.startCpuProfile', 'dispose'],
  ['CPUProfileHandle', 'node:worker_threads.Worker.prototype.startCpuProfile', 'asyncDispose'],
  ['HeapProfileHandle', 'node:worker_threads.Worker.prototype.startHeapProfile', 'asyncDispose'],
]) {
  const owner = 'node:v8.' + type
  for (const suffix of ['', '.prototype.stop', '.prototype[Symbol.' + dispose + ']']) {
    handles.set(owner + suffix, factory)
  }
}

const registrations = new Set([
  'node:v8.startupSnapshot.addDeserializeCallback',
  'node:v8.startupSnapshot.addSerializeCallback',
  'node:v8.startupSnapshot.setDeserializeMainFunction',
])

export function declarationCondition(id, report, tests) {
  if (/^node:process\.versions\.(ares|modules|openssl|uv|v8|zlib)$/.test(id)) {
    return {
      category: 'conditional', condition: '当前运行时实际组件',
      route: 'Node 的编译依赖、V8 版本或扩展 ABI 不适用于系统会话。兼容发行信息选项也不提供这些值',
    }
  }
  if (/^node:process\.permission(?:\.|$)/.test(id)) {
    return {
      category: 'conditional', route: 'Node 需显式开启权限模型。宿主按次授权，未提供同步全局查询和不可逆撤权',
    }
  }
  if (id === 'global.gc') {
    return { category: 'conditional', route: '系统引擎没有公开强制垃圾回收入口' }
  }
  if (id === 'node:async_hooks.AsyncHook.prototype.promiseResolve' || /^node:v8\.(init|before|after|settled)$/.test(id)) {
    return { category: 'callback', route: '调用方提供的 Promise 生命周期回调，系统引擎没有公开对应的 V8 通知' }
  }
  if (['global.PerformanceObserver.bind', 'node:perf_hooks.PerformanceObserver.bind'].includes(id)) {
    return { category: 'typeDeclaration', route: '实际继承 Function.prototype.bind，仅核对该引用，不代表 AsyncResource.bind' }
  }
  if (['node:constants.O_DIRECT', 'node:fs.constants.O_DIRECT', 'node:fs/promises.constants.O_DIRECT'].includes(id)) {
    return { category: 'conditional', condition: '系统文件打开标志', route: '按运行平台提供，三个入口分别检查字段是否存在以及数值' }
  }
  if (id === 'node:constants.defaultCipherList') {
    return { category: 'conditional', condition: '首次加载 constants 时已加载 crypto', route: '常量表冻结后不补写此字段' }
  }
  if (id.startsWith('node:sqlite.')) {
    const module = report.modules?.['node:sqlite']
    if (module?.reference?.registrationOnly && (!module.target || module.target.registrationOnly) &&
        !module.behavior?.executed && !tests.length) {
      return { category: 'registrationOnly', route: '本轮仅检查内置模块注册状态，未加载数据库或执行该接口' }
    }
  }
  const factory = handles.get(id)
  if (factory) {
    const status = report.apis[factory]?.status ?? null
    return {
      category: 'factoryCandidate', factory, factoryStatus: status,
      route: factory + '() 返回的采样句柄' + (status ? '（工厂反射 ' + status + '）' : '（无工厂反射记录）'),
    }
  }
  if (registrations.has(id)) {
    return {
      category: 'conditional', condition: '构建启动快照',
      route: '普通启动时拒绝注册，ERR_NOT_BUILDING_SNAPSHOT 只证明拒绝分支',
    }
  }
  const timing = 'node:perf_hooks.PerformanceNodeEntry'
  if (id === timing || id === timing + '.prototype.detail') {
    return {
      category: 'factoryCandidate',
      route: 'PerformanceObserver 接收的 Node.js 性能条目，例如 timerify() 的 function 记录。构造器未公开',
    }
  }
  if (id === timing + '.prototype.kind' || id === timing + '.prototype.flags') {
    const key = id.slice(id.lastIndexOf('.') + 1)
    return {
      category: 'conditional', condition: 'entryType === "gc"',
      route: 'GC 记录的自有访问器已弃用（DEP0152），现从 detail.' + key + ' 读取',
    }
  }
  if (id === 'node:stream/iter.SyncShare.prototype.bufferSize' && report.metadata?.referenceVersion === 'v24.24.0') {
    return {
      category: 'conditional',
      route: '文档列出 bufferSize，Node.js v24.24.0 的内置 SyncShareImpl 未公开该属性。有积压时也不存在',
    }
  }
}
