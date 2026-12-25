const delta = 'Pi '
const tail = '你好'
const usage = { input_tokens: 5, output_tokens: 3, total_tokens: 8 }
const item = { type: 'message', role: 'assistant', id: 'msg_1', content: [] }

function event(type, fields) {
  return 'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n'
}

function chat(content, finish = false) {
  const choice = { index: 0, delta: { content }, finish_reason: finish ? 'stop' : null }
  const data = { id: 'chat_1', object: 'chat.completion.chunk', choices: [choice] }
  if (finish) data.usage = { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
  return 'data: ' + JSON.stringify(data) + '\n\n'
}

// 首段之后必须等脚本确认才能发送末段，防止整包缓冲被误判为流式传输。
function responses(delta, tail) {
  const done = { ...item, content: [{ type: 'output_text', text: delta + tail }] }
  return {
    path: '/v1/responses',
    first: event('response.created', { response: { id: 'resp_1' } }) +
      event('response.output_item.added', { output_index: 0, item }) +
      event('response.output_text.delta', { output_index: 0, delta }),
    last: event('response.output_text.delta', { output_index: 0, delta: tail }) +
      event('response.output_item.done', { output_index: 0, item: done }) +
      event('response.completed', { response: { id: 'resp_1', status: 'completed', output: [done], usage } }),
  }
}

function anthropic(delta, tail) {
  return {
    path: '/v1/messages?beta=true',
    first: event('message_start', { message: { ...item, usage: { input_tokens: 5, output_tokens: 0 } } }) +
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: delta } }),
    last: event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: tail } }) +
      event('content_block_stop', { index: 0 }) +
      event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }) +
      event('message_stop', {}),
  }
}

export function textReplies(first, last) {
  return {
    responses: responses(first, last),
    completions: {
      path: '/v1/chat/completions',
      first: chat(first),
      last: chat(last, true) + 'data: [DONE]\n\n',
    },
    messages: anthropic(first, last),
  }
}

export const replies = textReplies(delta, tail)

// 在数字中间切开工具参数，调用编号必须沿用到下一次请求。
function toolExchange(name, args) {
  const call = { type: 'function_call', name, id: 'fc_1', call_id: 'call_1', arguments: '' }
  const complete = { ...call, arguments: args.join(''), status: 'completed' }
  const tool = { type: 'tool_use', name, id: 'tool_1', input: {} }
  return {
    'openai-responses': [replies.responses, {
      first: event('response.created', { response: { id: 'resp_2' } }) +
        event('response.output_item.added', { output_index: 0, item: call }) +
        event('response.function_call_arguments.delta', { output_index: 0, delta: args[0] }),
      last: event('response.function_call_arguments.delta', { output_index: 0, delta: args[1] }) +
        event('response.function_call_arguments.done', { output_index: 0, arguments: complete.arguments }) +
        event('response.output_item.done', { output_index: 0, item: complete }) +
        event('response.completed', { response: { id: 'resp_2', status: 'completed', output: [complete], usage } }),
    }, responses('17', '02')],
    'anthropic-messages': [replies.messages, {
      first: event('message_start', { message: { ...item, usage: { input_tokens: 5, output_tokens: 0 } } }) +
        event('content_block_start', { index: 0, content_block: tool }) +
        event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: args[0] } }),
      last: event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: args[1] } }) +
        event('content_block_stop', { index: 0 }) +
        event('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }) +
        event('message_stop', {}),
    }, anthropic('17', '02')],
  }
}

function chatTool(fragment, start) {
  const entry = start
    ? { index: 0, id: 'call_1', type: 'function', function: { name: 'codemode', arguments: fragment } }
    : { index: 0, function: { arguments: fragment } }
  const choice = { index: 0, delta: { tool_calls: [entry] }, finish_reason: start ? null : 'tool_calls' }
  const data = { id: 'chat_2', object: 'chat.completion.chunk', choices: [choice] }
  if (!start) data.usage = { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
  return 'data: ' + JSON.stringify(data) + '\n\n'
}

export const toolReplies = toolExchange('multiply', ['{"a":3', '7,"b":46}'])
const script = ['{"code":"text(await tools.multiply({a:3', '7,b:46}))"}']
export const durableReplies = {
  ...toolExchange('codemode', script),
  'openai-completions': [replies.completions, {
    first: chatTool(script[0], true),
    last: chatTool(script[1], false) + 'data: [DONE]\n\n',
  }, textReplies('17', '02').completions],
}

const streamed = {
  events: ['start', 'text_start', 'text_delta', 'text_delta', 'text_end', 'done'],
  deltas: [delta, tail], stop: 'stop', text: delta + tail, usage: [5, 3, 8],
}

const error = { message: 'Local credential refused', type: 'authentication_error' }
export const refusal = JSON.stringify({ type: 'error', error })
const messages = {
  responses: 'OpenAI API error (401): ' + JSON.stringify(error),
  completions: '401: ' + JSON.stringify(error),
  messages: '401 ' + refusal,
}

// 提供程序对中断时已开放的文本块、首段用量及 401 信息有不同约定。
export const expected = Object.fromEntries(Object.keys(replies).map(name => [name, {
  stream: streamed,
  cancel: {
    events: ['start', 'text_start', 'text_delta', ...(name === 'completions' ? ['text_end'] : []), 'error'],
    deltas: [delta], stop: 'aborted', text: delta, usage: name === 'messages' ? [5, 0, 5] : [0, 0, 0],
  },
  refused: { events: ['error'], deltas: [], stop: 'error', usage: [0, 0, 0], error: messages[name] },
}]))
