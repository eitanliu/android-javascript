// 只依赖 Node.js 内置模块与全局 fetch，同一脚本在桌面进程和系统引擎中运行。
module.exports = async function query({ baseUrl, apiKey }) {
  const { once } = require('node:events')
  const { Readable } = require('node:stream')
  const { json } = require('node:stream/consumers')
  const url = new URL(baseUrl.replace(/\/+$/, '') + '/models')
  const transport = url.protocol === 'https:' ? require('node:https') : require('node:http')
  const headers = { Accept: 'application/json' }
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey
  const first = transport.get(url, { headers, agent: false })
  const [response] = await once(first, 'response')
  const native = await json(response)
  const second = await fetch(url, { headers, redirect: 'manual' })
  const web = await json(Readable.fromWeb(second.body))
  const ids = body => body.data.map(item => item.id).sort()
  return {
    status: [response.statusCode, second.status],
    complete: response.complete && second.bodyUsed,
    count: ids(native).length,
    same: JSON.stringify(ids(native)) === JSON.stringify(ids(web)),
  }
}
