import { readFile as readWorkspaceFile } from 'node:fs/promises'

const textOf = message => message?.content?.filter?.(part => part.type === 'text').map(part => part.text).join('') ?? ''
globalThis.workspaceText = textOf

// 三个入口使用同一组文件、回执和调用编号断言，只按各自公开的消息结构取出本轮记录。
globalThis.workspaceResult = async (phase, expected, items, changes = [], verify) => {
  const last = items.findLast(item => item.role === 'assistant')
  if (!last) throw Error('MISSING_ASSISTANT')
  const reply = textOf(last)
  const tools = items.filter(message => message.role === 'toolResult')
  const calls = items.filter(item => item.role === 'assistant')
    .flatMap(item => item.content.filter(part => part.type === 'toolCall'))
  const reads = tools.filter(tool => !tool.isError && tool.toolName === 'read' && textOf(tool).includes(expected)
    && calls.some(call => call.name === 'read' && call.id === tool.toolCallId && call.arguments.path === 'proof.txt'))
  const partial = changes.filter(value => value.length < reply.length && reply.startsWith(value))
  return {
    phase, api: last.api, model: last.model, stop: last.stopReason, updates: changes.length, partial: partial.length,
    ordered: changes.every((value, i) => reply.startsWith(value) && (i === 0 || value.startsWith(changes[i - 1]))),
    match: reply.trim() === expected, calls: calls.length, results: tools.length, reads: reads.length,
    tokens: items.reduce((sum, item) => sum + (item.usage?.totalTokens ?? 0), 0),
    ...(verify ? await verify(calls, tools) : {}),
  }
}

const shellCommand = 'cat task.txt > checked.txt && cat checked.txt'
globalThis.workspaceTurns = async (send, history, { proof, previous, home, sdk }, progress) => {
  const count = history.length
  if (previous) {
    const restored = history.findLast(item => item.role === 'assistant')
    if (textOf(restored).trim() !== proof) throw Error('MISSING_HISTORY')
    const reply = await send('resume',
      'Without using any tools, repeat only the number from your last reply. Output digits only.', proof)
    return { history: count, rounds: [reply] }
  }
  const read = path => readWorkspaceFile(home + '/' + path, 'utf8')
  const direct = sdk === 'ai'
  const field = sdk === 'durable' ? '.value' : '.structuredContent.value'
  const receipt = String(Number(proof) + 3)
  const steps = [
    ['read', 'Use read exactly once on proof.txt. Reply with only the eight digits you read.', proof],
    ['write', 'Use write exactly once to create task.txt containing the single line "ticket=NUMBER stage=draft". ' +
      'Substitute the eight digits from your previous answer for NUMBER. Reply only WRITTEN.', 'WRITTEN'],
    ['edit', 'Use edit exactly once on task.txt. Replace the unique text stage=draft with stage=ready using edits. ' +
      'Keep all other bytes. Reply only EDITED.', 'EDITED'],
    ['bash', 'Use bash exactly once with the following exact command. Reply with only the ticket number in its output. ' +
      'Command: ' + shellCommand, proof],
    ['stdio', direct
      ? 'Call mcp__workspace__inspect exactly once with {}. Reply with only the resulting number.'
      : 'Use codemode exactly once with this JavaScript. Reply with only the resulting number. ' +
        'text((await tools.mcp__workspace__inspect({}))' + field + ')', receipt],
    ['http', direct
      ? 'Call mcp__counter__finish exactly once with value set to the integer from your previous answer. Reply with only the resulting number.'
      : 'Use codemode exactly once. In this JavaScript replace NUMBER with the integer from your previous answer. ' +
        'Reply with only the resulting number. text((await tools.mcp__counter__finish({value: NUMBER}))' + field + ')',
      String(Number(proof) + 20)],
  ]
  const rounds = []
  let written
  for (const [phase, instruction, expected] of steps) {
    const mcp = phase === 'stdio' ? 'mcp__workspace__inspect' : phase === 'http' ? 'mcp__counter__finish' : undefined
    const nested = direct ? undefined : mcp
    const tool = nested ? 'codemode' : mcp ?? phase
    const prompt = instruction + ' Do not use any other tool. Use only the current folder and relative paths.'
    const result = await send(phase, prompt, expected, async (calls, tools) => {
      const call = calls.find(item => item.name === tool)
      const reply = call && tools.find(item => item.toolCallId === call.id && item.toolName === tool)
      const ok = !!reply && !reply.isError
      const outputs = textOf(reply)
      let verified = false
      if (ok) {
        if (phase === 'read') verified = call.arguments.path === 'proof.txt' && outputs.includes(proof)
        if (phase === 'write') {
          written = await read('task.txt')
          verified = call.arguments.path === 'task.txt' && written === call.arguments.content &&
            written.trimEnd() === 'ticket=' + proof + ' stage=draft'
        }
        if (phase === 'edit') verified = call.arguments.path === 'task.txt' &&
          await read('task.txt') === written.replace('stage=draft', 'stage=ready')
        if (phase === 'bash') verified = call.arguments.command === shellCommand &&
          outputs.includes('ticket=' + proof + ' stage=ready') && await read('checked.txt') === await read('task.txt')
        if (mcp) verified = outputs.includes(expected) && (!nested ||
          reply.details?.calls?.some(item => item.name === nested && item.status === 'ok') === true)
      }
      return { tool, ok, verified, ...(nested ? { nested } : {}) }
    })
    rounds.push(result)
    progress(phase + (result.verified ? '-ok' : '-failed'))
    if (result.calls !== 1 || result.results !== 1 || !result.verified || !result.match || result.stop !== 'stop') break
  }
  return { history: count, rounds }
}
