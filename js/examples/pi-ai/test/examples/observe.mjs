import { textReplies } from '../responses.mjs'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'

// 记录参数本身，避免终端宽度、对象折行和颜色影响两端对照。每个示例独占一个进程或 isolate。
export async function observe(entry, args, transport) {
  const log = []
  const errors = []
  let stdout = ''
  let updates = 0
  const save = list => (...values) => list.push(JSON.parse(JSON.stringify(values)))
  console.log = save(log)
  console.error = save(errors)
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = chunk => {
    stdout += chunk
    if (chunk !== 'answer: ' && chunk !== '\n' && chunk.length) updates++
    return true
  }
  process.argv = [process.execPath, entry, ...args]
  delete process.env.OPENAI_API_KEY
  const requests = []
  const live = transport && transport !== 'fixture'
  const children = []
  function track({ process: child }) {
    const record = { spawned: false }
    children.push(record)
    child.once('spawn', () => {
      record.spawned = true
      if (child.spawnfile === 'which') record.lookup = child.spawnargs.slice(1)
    })
    child.once('exit', (code, signal) => Object.assign(record, { code, signal }))
  }
  subscribe('child_process', track)
  if (transport) {
    // 只给原示例一个占位值，传输层检查它实际发出的请求。正式凭据不交给示例。
    process.env.OPENAI_API_KEY = 'fixture'
    const send = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body)
      const { model, input, stream } = body
      if (new URL(url).pathname !== '/v1/responses' || model !== 'gpt-6-sol' || !stream ||
          !JSON.stringify(input).includes('Write a long poem') || requests.length) throw Error('Unexpected example request')
      requests.push({ model, stream })
      if (live) {
        const headers = new Headers(init.headers)
        headers.delete('authorization')
        if (transport.apiKey) headers.set('authorization', 'Bearer ' + transport.apiKey)
        const reply = await send(transport.baseUrl + '/responses', {
          ...init, headers, redirect: 'manual', body: JSON.stringify({ ...body, model: transport.model }),
        })
        requests[0].status = reply.status
        requests[0].model = transport.model
        return reply
      }
      const { first, last } = textReplies('A winter sky, ', 'a quiet lake.').responses
      return new Response(first + last, { headers: { 'content-type': 'text/event-stream' } })
    }
  }
  try {
    await import(entry)
    if (process.exitCode) throw Error('Example exited with code ' + process.exitCode)
    if (live) {
      const completed = !log.length && stdout.startsWith('answer: ') && stdout.endsWith('\n')
      return { completed, requests, updates, length: stdout.slice('answer: '.length).trim().length }
    }
    return { log, errors, stdout, requests, children }
  } finally {
    unsubscribe('child_process', track)
    process.stdout.write = write
  }
}
