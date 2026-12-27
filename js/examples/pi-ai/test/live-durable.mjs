import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chat } from '../chat.mjs'
import { durableChat } from '../durable-chat.mjs'

// 与 Roam 共享原文。只统计完整回答之前的非空前缀，不把最终文本交付算作中间进度。
export async function verifyLongText(config, durable) {
  const passage = new URL('../../pi-roam/test/assets/stream-passage.txt', import.meta.url)
  const expected = (await readFile(passage, 'utf8')).trim()
  const prompt = 'Do not use any tools. Copy this paragraph exactly, without quotation marks or comments: ' + expected
  const directory = await mkdtemp(join(tmpdir(), 'pi-stream-'))
  try {
    const send = durable ? durableChat : chat
    let text = ''
    let partial = 0
    const response = await send({ ...config, directory, prompt, useTool: false }, event => {
      if (event.type !== 'text' || !event.text) return
      text += event.text
      if (!expected.startsWith(text)) throw Error('INCOMPLETE_TEXT')
      if (text.length < expected.length) partial++
    })
    const { stop, deltas, calls } = response
    console.log(config.api, durable ? 'Durable' : 'Pi AI', 'long', { stop, deltas, partial, calls, match: text === expected })
    if (stop !== 'stop' || !partial || calls || text !== expected) throw Error('INCOMPLETE_TEXT')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

// 只有显式使用 --live --durable 才会发送真实请求。仅报告统计信息，不输出连接参数和响应正文。
export async function verifyDurable(config) {
  const base = await mkdtemp(join(tmpdir(), 'pi-durable-live-'))
  let history = []
  try {
    for (const useTool of [false, true]) {
      const prompt = useTool
        ? '请只调用一次 codemode 工具，代码参数 code 必须是 text(await tools.multiply({a:37,b:46}))。收到工具结果后只回复计算结果的数字。'
        : 'What is the capital of France? Reply with the city name only.'
      const directory = join(base, useTool ? 'tool' : 'text')
      let text = ''
      let products = 0
      const reply = await durableChat({ ...config, directory, prompt, useTool, history }, event => {
        if (event.type === 'text') text += event.text
        if (event.type === 'tool' && event.name === 'multiply' && event.result === '1702') products++
      })
      const { status, stop, deltas, codeCalls, nested, calls, tokens } = reply
      const match = useTool ? text.trim() === '1702' : /^Paris\b/i.test(text.trim())
      console.log(config.api, 'Durable', status, stop, '文本更新', deltas, 'Code Mode', codeCalls,
        '嵌套乘法', nested, '匹配', match, 'Token 用量', tokens)
      if (status !== 'done' || stop !== 'stop' || !deltas || !match) throw Error('INCOMPLETE_TEXT')
      if (products !== Number(useTool) || codeCalls !== products || nested !== products || calls !== products) {
        throw Error('INCOMPLETE_TOOL')
      }
      history = reply.messages
      if (!history.length || (config.apiKey && JSON.stringify(history).includes(config.apiKey))) throw Error('INVALID_HISTORY')
    }
  } finally {
    await rm(base, { recursive: true })
  }
}
