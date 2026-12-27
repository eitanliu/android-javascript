import { iterBrotliCases } from './iter-brotli.mjs'
import { iterClassicCases } from './iter-classic.mjs'
import { iterCodecCases } from './iter-codecs.mjs'
import { iterFileHandleCases } from './iter-file-handle.mjs'
import { iterFrameCases } from './iter-frame-cases.mjs'
import { iterModuleCases } from './iter-modules.mjs'
import { iterNamespaceCases } from './iter-namespace.mjs'
import { iterPipelineCases } from './iter-pipeline.mjs'
import { iterPushCases } from './iter-push.mjs'
import { iterShareCases } from './iter-share.mjs'
import { iterSourceCases } from './iter-source.mjs'
import { iterZstdCases } from './iter-zstd.mjs'

// 默认入口保留拒绝样本，实验 API 与传统流的同名方法分别登记。
export function iterCases() {
  return [
    ...iterModuleCases(), ...iterSourceCases(), ...iterPipelineCases(), ...iterPushCases(),
    ...iterShareCases(), ...iterClassicCases(), ...iterCodecCases(), ...iterNamespaceCases(), ...iterFileHandleCases(),
    ...iterZstdCases(), ...iterBrotliCases(), ...iterFrameCases(),
  ]
}
