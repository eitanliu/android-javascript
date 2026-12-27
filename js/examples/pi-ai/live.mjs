import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chat, endpoint, listModels } from './chat.mjs'

// 只读取本项目推理服务所需字段。
export function configuration(source, options = {}) {
  const values = new Map()
  for (const line of source.split(/\r?\n/)) {
    const pair = /^\s*(ai-domian|ai-domain|ai-key|ai-model)\s*[:=]\s*(.*)$/.exec(line)
    if (pair) values.set(pair[1], pair[2].trim().replace(/\\([:=])/g, '$1'))
  }
  const api = options.api ?? 'openai-completions'
  const urls = new Set(['ai-domian', 'ai-domain'].map(k => values.get(k)).filter(Boolean).map(s => endpoint(s, api)))
  if (urls.size !== 1) throw Error('INVALID_ENDPOINT')
  const [baseUrl] = urls
  const model = (options.model || values.get('ai-model') || '').trim()
  const apiKey = values.get('ai-key') ?? ''
  if (apiKey && model === apiKey) throw Error('INVALID_MODEL')
  return { api, baseUrl, apiKey, model }
}

function deliver(serial, settings) {
  // 桌面和设备均不通过命令行参数传密钥。打开后再次验证描述符，取消导入时也不会写入普通文件。
  const command = "run-as com.eitanliu.javascript.sample sh -c '" +
    "test -p cache/pi-ai-import && exec 8<>cache/pi-ai-import && test -p /proc/self/fd/8 && cat >&8'"
  execFileSync('adb', ['-s', serial, 'shell', '-T', command], {
    input: JSON.stringify(settings) + '\n',
    stdio: ['pipe', 'ignore', 'pipe'],
  })
}

async function main() {
  const { values } = parseArgs({
    options: {
      properties: { type: 'string', default: 'local.properties' },
      model: { type: 'string' },
      api: { type: 'string' },
      device: { type: 'string' },
      describe: { type: 'boolean' },
      list: { type: 'boolean' },
      live: { type: 'boolean' },
      durable: { type: 'boolean' },
      long: { type: 'boolean' },
    },
  })
  if ([values.device, values.list, values.live, values.describe].filter(Boolean).length !== 1 ||
      ((values.durable || values.long) && !values.live)) {
    throw Error('INVALID_ACTION')
  }
  const config = configuration(await readFile(values.properties, 'utf8'), values)
  if (values.describe) {
    console.log(JSON.stringify({ model: config.model, api: config.api }))
    return
  }
  if (values.device) {
    deliver(values.device, config)
    console.log('配置已发送，请在调试版连接设置中核对后应用。')
    return
  }
  if (values.list) {
    const models = await listModels(config)
    for (const model of models) if (!/[\u0000-\u001f\u007f]/.test(model)) console.log(model)
    return
  }
  if (!config.model) throw Error('MISSING_MODEL')
  if (values.long) {
    const { verifyLongText } = await import('./test/live-durable.mjs')
    return verifyLongText(config, values.durable)
  }
  if (values.durable) {
    const { verifyDurable } = await import('./test/live-durable.mjs')
    return verifyDurable(config)
  }
  let reply = ''
  const first = await chat({ ...config, prompt: '请仅回复以下文字，不加其他内容：Pi AI 流式对话验证成功。' }, event => {
    if (event.type === 'text') reply += event.text
  })
  if (!first.deltas || first.stop !== 'stop') throw Error('INCOMPLETE_TEXT')
  console.log(config.api, '流式对话完成，文本增量', first.deltas, 'Token 用量', first.tokens,
    '回复匹配', reply.trim() === 'Pi AI 流式对话验证成功。')
  let confirmed = false
  let text = ''
  const next = await chat({
    ...config, history: first.messages, useTool: true,
    prompt: '请调用 multiply 工具计算 37 × 46。必须先调用工具，收到工具结果后只回复数字。',
  }, event => {
    if (event.type === 'tool') {
      confirmed ||= event.name === 'multiply' && event.result === '1702' &&
        ((event.a === 37 && event.b === 46) || (event.a === 46 && event.b === 37))
    }
    if (event.type === 'text') text += event.text
  })
  if (!confirmed || next.stop !== 'stop' || !text.includes('1702')) throw Error('INCOMPLETE_TOOL')
  console.log(config.api, '工具执行和结果回传完成，工具调用', next.calls, '次，文本增量', next.deltas,
    'Token 用量', next.tokens, '回复匹配', text.trim() === '1702')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    const reason = /^(HTTP_\d{3}|INVALID_ENDPOINT|INVALID_ACTION|MISSING_MODEL|INCOMPLETE_TEXT|INCOMPLETE_TOOL|NETWORK_ERROR|STREAM_ERROR)$/
    console.error(reason.test(error.message) ? error.message : '操作失败，请检查本机配置或调试版导入状态。')
    process.exitCode = 1
  })
}
