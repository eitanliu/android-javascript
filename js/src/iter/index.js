import {
  from, fromSync, bytes, text, arrayBuffer, array, bytesSync, textSync, arrayBufferSync, arraySync, merge,
} from './source'
import { pull, pullSync, pipeTo, pipeToSync, tap, tapSync } from './pipeline'
import { push, duplex, ondrain } from './push'
import { broadcast, Broadcast } from './broadcast'
import { share, shareSync, Share, SyncShare } from './share'
import { installClassic } from './classic'
import { codecModules } from './codecs'
import { installFileIteration } from '../file-readers'
import { attachFileIteration } from './file-handle'

// 协议使用公开的跨模块符号，只有显式开启的会话才注册实验入口。
export function iteratorModules(stream, zlib) {
  installFileIteration(attachFileIteration)
  const protocols = Object.fromEntries([
    'toStreamable', 'toAsyncStreamable', 'broadcastProtocol', 'shareProtocol', 'shareSyncProtocol', 'drainableProtocol',
  ].map(name => [name, Symbol.for('Stream.' + name)]))
  const factories = {
    push, duplex, from, fromSync, pull, pullSync, pipeTo, pipeToSync,
    bytes, text, arrayBuffer, array, bytesSync, textSync, arrayBufferSync, arraySync, merge, broadcast,
  }
  const tools = { tap, tapSync, ondrain }
  const Stream = Object.freeze({ ...factories, share, shareSync, ...tools, ...protocols })
  const api = {
    Stream, ...protocols, ...factories, Broadcast, share, shareSync, Share, SyncShare, ...tools,
    ...installClassic(stream),
  }
  // 打包器会缩短局部符号名。公开的异步函数也需要保留其导出名称。
  for (const [key, fn] of Object.entries(api)) {
    if (typeof fn === 'function' && fn.name !== key) Object.defineProperty(fn, 'name', { value: key })
  }
  return { 'stream/iter': api, 'zlib/iter': codecModules(zlib) }
}
