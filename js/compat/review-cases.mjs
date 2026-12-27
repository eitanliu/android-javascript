import { agentReviewCases } from './review-agent.mjs'
import { cryptoReviewCases } from './review-crypto.mjs'
import { dnsReviewCases } from './review-dns.mjs'
import { eventReviewCases } from './review-events.mjs'
import { fileReviewCases } from './review-files.mjs'
import { globalReviewCases } from './review-globals.mjs'
import { httpReviewCases } from './review-http.mjs'
import { inheritedReviewCases } from './review-inherited.mjs'
import { iteratorReviewCases } from './review-iter.mjs'
import { moduleReviewCases } from './review-modules.mjs'
import { networkReviewCases } from './review-network.mjs'
import { platformReviewCases } from './review-platform.mjs'
import { processReviewCases } from './review-process.mjs'
import { streamReviewCases } from './review-streams.mjs'
import { terminalReviewCases } from './review-terminal.mjs'
import { textReviewCases } from './review-text.mjs'
import { utilityReviewCases } from './review-utilities.mjs'
import { valueReviewCases } from './review-values.mjs'
import { workerReviewCases } from './review-workers.mjs'
import { zlibReviewCases } from './review-zlib.mjs'

// 每个公开入口通过实际接收者操作。同名方法的证据只归属用例明确访问的路径。
export function reviewCases(sourceDir) {
  return [
    ...agentReviewCases(), ...cryptoReviewCases(sourceDir), ...dnsReviewCases(), ...eventReviewCases(), ...fileReviewCases(),
    ...globalReviewCases(), ...httpReviewCases(), ...inheritedReviewCases(), ...iteratorReviewCases(),
    ...moduleReviewCases(), ...networkReviewCases(),
    ...platformReviewCases(), ...processReviewCases(), ...streamReviewCases(),
    ...terminalReviewCases(), ...textReviewCases(),
    ...utilityReviewCases(), ...valueReviewCases(), ...workerReviewCases(), ...zlibReviewCases(),
  ]
}
