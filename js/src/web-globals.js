import 'fast-text-encoding'
import { AbortController, AbortSignal } from 'abort-controller/dist/abort-controller.mjs'
import * as streams from 'web-streams-polyfill'

// 流模块初始化时就会读取这些构造器。只在缺失时补充，保留系统实现。
globalThis.self ??= globalThis
globalThis.AbortController ??= AbortController
globalThis.AbortSignal ??= AbortSignal
for (const [name, value] of Object.entries(streams)) globalThis[name] ??= value
