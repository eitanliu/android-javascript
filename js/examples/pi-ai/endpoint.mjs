// 三种入口都接受服务根地址、带前缀的网关地址和完整协议请求地址。
export function endpoint(baseUrl, api) {
  const url = new URL(baseUrl.trim())
  if (!['openai-completions', 'openai-responses', 'anthropic-messages'].includes(api) ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash) throw Error('INVALID_ENDPOINT')
  let path = url.pathname.replace(/\/+$/, '')
  if (api === 'anthropic-messages') path = path.replace(/\/v1(?:\/messages)?$/, '')
  else path = path.replace(/\/(?:chat\/completions|responses)$/, '') || '/v1'
  return url.origin + path
}
