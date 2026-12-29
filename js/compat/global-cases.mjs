import { globalBinaryCases } from './global-binary-cases.mjs'
import { globalEnvironmentCases } from './global-environment-cases.mjs'
import { globalEventCases } from './global-event-cases.mjs'
import { globalFetchCases } from './global-fetch-cases.mjs'
import { globalMessagingCases } from './global-messaging-cases.mjs'
import { globalStreamCases } from './global-stream-cases.mjs'
import { globalTimingUrlCases } from './global-timing-url-cases.mjs'

// WebSocket 在单独的授权回环用例里建立连接。其余全局入口只使用当前会话的对象。
export function globalMemberCases() {
  return [
    ...globalEnvironmentCases(), ...globalEventCases(), ...globalFetchCases(), ...globalBinaryCases(),
    ...globalStreamCases(), ...globalTimingUrlCases(), ...globalMessagingCases(),
  ]
}
