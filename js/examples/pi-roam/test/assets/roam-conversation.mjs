import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { idOf, sessionOf, ThingsList, until, uuidv7, withTicks } from '@earendil-works/pi-roam/v1'
import { ThisDevice } from '@earendil-works/pi-roam/v1/environments'
import { CompatibleKind } from '@earendil-works/pi-roam/v1/providers'
import { makeWorkspace, OneThing, People, Things, thingIdFor } from '@earendil-works/pi-roam/v1/server'
import { AgentConversation, AgentKind, SessionWorkspace } from '@earendil-works/pi-roam/v1/sessions'

// 同一份测试在原生进程和系统引擎中运行，使用网页所持的 AgentConversation 及其实际视图。
// 短回答可能在一次进度提交内完成，用较长的固定段落区分生成中的前缀和最后的完整答案。
const paragraph = 'Morning light fell across the quiet river. Two small boats passed beneath the old stone bridge. ' +
  'The baker opened her door and put a loaf on the counter. Outside, a blue bicycle rested against the garden wall. ' +
  'By noon the square was full of voices. A painter carried three small boxes of colors up the hill. ' +
  'Near the station a boy was reading a book about the stars. He had drawn a map in the margin of the last page. ' +
  'Beyond the roofs a line of geese turned east. As the shadows grew longer the market closed and the boats returned. ' +
  'The last ferry brought a family with a green suitcase and a bundle of yellow flowers. They stopped to buy bread. ' +
  'When the lamps came on, their reflections reached almost to the steps on the other side of the water.'
const textOf = message => message?.content?.filter?.(part => part.type === 'text').map(part => part.text).join('') ?? ''
const messages = entries => entries.flatMap(entry => entry.model ?? [])

async function turn(feed, ctx, phase, prompt, expected) {
  const watch = await withTicks(feed, 'read').view.watch(ctx)
  const changes = []
  try {
    const prior = watch.value?.entries.at(-1)?.id ?? 0
    const settled = Promise.withResolvers()
    watch.start(async call => {
      if (call.kind !== 'value' || !call.value) return
      const view = call.value
      const progress = textOf(view.docs['pi.live']?.generation?.message)
      if (progress && changes.at(-1) !== progress) changes.push(progress)
      const items = messages(view.entries.filter(entry => entry.id > prior))
      const last = items.findLast(item => item.role === 'assistant')
      if (last && last.stopReason !== 'toolUse' && last.stopReason) settled.resolve({ items, last })
    })
    const sending = withTicks(feed, 'send').submit({ parts: [prompt], whenBusy: 'steer', requestId: uuidv7() }, ctx)
    const end = watch.closed.then(() => { throw Error('WATCH_CLOSED') })
    const [, { items, last }] = await Promise.all([sending, Promise.race([settled.promise, end])])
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
    }
  } finally {
    await watch.stop()
  }
}

async function createSession(root, person, home, model) {
  const things = await root.get(Things, {})
  const pi = await things.pi({}, root)
  const device = await root.get(OneThing, { kind: ThisDevice.name })
  const machine = await until(device.thing, id => id !== '', root)
  const { workspace } = await makeWorkspace(things, SessionWorkspace, {
    workspace: pi, name: 'Conversation', by: { kind: 'person', person },
    input: {
      shared: false,
      model: { provider: thingIdFor(pi, CompatibleKind, 'android'), model, thinking: 'off' },
      location: { kind: 'folder', location: { machine, folder: home } },
    },
  }, root)
  return sessionOf(workspace)
}

// 重启后由同一个会话编号找回实际主对话。问题不携带数字，第二次启动前工作文件已移除。
globalThis.verifyRoam = async (server, { home, model, proof, previous }, progress = () => {}) => {
  const context = withAbortSignal(AbortSignal.timeout(150000), BACKGROUND_CONTEXT)
  const { host } = server
  return host.root(async root => {
    const { person, name } = await (await root.get(People, {})).owner({}, root)
    progress('owner')
    const session = previous ?? await createSession(root, person, home, model)
    progress('session')
    const hold = await server.openWorker(session)
    try {
      return await host.root(async ctx => {
        const list = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: '' })
        const { rows } = await until(list.list, value => value.rows.length > 0, ctx)
        const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, rows[0]) })
        const conversation = await until(agent.main, value => value !== null, ctx)
        const feed = await ctx.get(AgentConversation, { session, conversation })
        const view = await until(withTicks(feed, 'read').view, value => value != null, ctx)
        progress('ready')
        const history = messages(view.entries)
        const rounds = []
        if (previous) {
          const restored = history.some(item => item.role === 'assistant' && textOf(item).trim() === proof)
          if (!restored) throw Error('MISSING_HISTORY')
          rounds.push(await turn(feed, ctx, 'resume',
            'Without using any tools, repeat only the number from your last reply. Output digits only.', proof))
        } else {
          rounds.push(await turn(feed, ctx, 'stream',
            'Do not use any tools. Copy this paragraph exactly, without quotation marks or comments: ' + paragraph, paragraph))
          progress('stream')
          if (rounds[0].stop === 'stop') {
            rounds.push(await turn(feed, ctx, 'tool',
              'Use the read tool exactly once with path "proof.txt" in the current folder. Reply with only the digits in it. Do not use any other tools.',
              proof))
          }
        }
        return { session, conversation, history: history.length, rounds }
      }, root, { principal: { kind: 'person', person, name } })
    } finally {
      hold.release()
      await hold.runner.stop(session)
    }
  }, context)
}
