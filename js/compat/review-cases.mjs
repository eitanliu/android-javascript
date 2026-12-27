import { cryptoReviewCases } from './review-crypto.mjs'
import { eventReviewCases } from './review-events.mjs'
import { fileReviewCases } from './review-files.mjs'
import { globalReviewCases } from './review-globals.mjs'
import { httpReviewCases } from './review-http.mjs'
import { streamReviewCases } from './review-streams.mjs'
import { terminalReviewCases } from './review-terminal.mjs'
import { textReviewCases } from './review-text.mjs'
import { utilityReviewCases } from './review-utilities.mjs'
import { workerReviewCases } from './review-workers.mjs'
import { zlibReviewCases } from './review-zlib.mjs'

// 每个公开入口通过实际接收者操作。同名方法的证据只归属用例明确访问的路径。
export function reviewCases() {
  return [
    ...cryptoReviewCases(), ...eventReviewCases(), ...fileReviewCases(), ...globalReviewCases(),
    ...httpReviewCases(), ...streamReviewCases(), ...terminalReviewCases(), ...textReviewCases(),
    ...utilityReviewCases(), ...workerReviewCases(), ...zlibReviewCases(),
  ]
}
